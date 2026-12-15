import type {
  HostUplinkState,
  MachineConnectionStatus,
  MeshDesktopBridge,
  MeshPairingOfferView,
  MeshState,
  OpenRemoteTerminalInput,
  PairCodeLookupResult,
  RemoteFileContentResult,
  RemoteFileListResult,
  RemoteMachineSummary,
  RemoteTerminalSummary,
} from "../../shared/mesh-ipc";
import { base64urlDecode } from "../../electron/doriterm/crypto/encoding.js";
import {
  buildPairingDeepLink,
  buildPairingUrl,
  createPairingOffer,
  DEFAULT_PAIRING_WEB_ORIGIN,
  formatPairingCode,
  normalizePairingCode,
  PairingGuard,
  pairingSlotOf,
  parsePairingLink,
  type PairingOffer,
} from "../../electron/doriterm/crypto/pairing.js";
import {
  secureLink,
  type ClientHello,
} from "../../electron/doriterm/crypto/secure-link.js";
import { CloseCode } from "../../electron/doriterm/crypto/link.js";
import { SessionKind } from "../../electron/doriterm/crypto/kinds.js";
import { rawStaticKey } from "../../electron/doriterm/crypto/static-key.js";
import type { PairingSecret } from "../../electron/doriterm/crypto/client-flight.js";
import type { SecureLink } from "../../electron/doriterm/crypto/secured-link.js";
import { ed25519Signer } from "../../electron/doriterm/relay-client/signer.js";
import { systemWakeClock } from "../../electron/doriterm/relay-client/wake-watch.js";
import { Uplink, type UplinkState } from "../../electron/doriterm/relay-client/uplink.js";
import { connectRelayClient } from "../../electron/doriterm/relay-client/connector.js";
import { lookupPairSlot } from "../../electron/doriterm/relay-client/pair-lookup.js";
import { pairSlotOf } from "../../electron/doriterm/relay-client/wire/index.js";
import type { SessionLink } from "../../electron/doriterm/relay-client/session-link.js";
import { HcConnection, type HcTransport, type HelloInfo } from "../../electron/herdr-core/connection.js";
import { bridgeSecureLinkToHcTransport, byteLinkToHcTransport } from "../../electron/mesh/byte-link-transport.js";
import { createLocalHcTransport } from "./local-hc-transport";
import { emitRemoteTerminalsChanged } from "./native-remote-terminals";
import {
  base64ToBytes,
  bytesToBase64,
  fingerprintOf,
  listenMeshForwardRequests,
  nativeCreateSocket,
  nativeFetch,
  nativeListFiles,
  nativeReadFile,
  replyNativeForward,
  startNativeForward,
  stopNativeForward,
  type MeshForwardRequestPayload,
  type NativeForwardInfo,
} from "./tauri-mesh-native";
import {
  NativeMeshLedger,
  NativeMeshStore,
  type StoredRemoteMachine,
} from "./tauri-mesh-store";

const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;

export interface RemoteTerminalDescriptor {
  address: string;
  title?: string;
  name?: string;
  cwd?: string;
  argv?: string[];
  state?: string;
  exit_code?: number | null;
  labels?: Record<string, string>;
}

export interface RemoteTerminalCreationContext {
  input: OpenRemoteTerminalInput;
  machine: StoredRemoteMachine;
  hc: HcConnection;
  coreId: string;
  title: string;
  workspace: string;
  terminalAddress?: string;
  remoteArgv?: string[];
  terminal?: RemoteTerminalDescriptor;
}

export interface TauriMeshOptions {
  openLocalHc?: () => Promise<HcTransport>;
  createRemoteTerminal?: (context: RemoteTerminalCreationContext) => Promise<{ sessionId: string }>;
  log?: (message: string) => void;
}

export interface TauriMeshBridge extends MeshDesktopBridge {
  initialize(): Promise<void>;
  dispose(): void;
  connectRemoteTerminal(machineId: string): Promise<{
    hc: HcConnection;
    coreId: string;
    machineId: string;
    machineName: string;
  }>;
}

function requireRelayUrl(relayUrl: string | undefined): string {
  const trimmed = relayUrl?.trim() ?? "";
  if (trimmed === "") throw new Error("중계 서버 주소를 먼저 입력해 주세요.");
  return trimmed;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Missing ${field}`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Missing ${field}`);
  return trimmed;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function decodeBase64Utf8(value: string): string {
  return new TextDecoder().decode(base64ToBytes(value));
}

function classifyFileBytes(
  filePath: string,
  name: string,
  bytes: Uint8Array,
): RemoteFileContentResult {
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  const imageMime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
  };
  const mime = imageMime[extension];
  if (mime) {
    return {
      path: filePath,
      name,
      kind: "image",
      mimeType: mime,
      size: bytes.byteLength,
      dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}`,
    };
  }
  if (extension === ".pdf") {
    return {
      path: filePath,
      name,
      kind: "pdf",
      mimeType: "application/pdf",
      size: bytes.byteLength,
      dataUrl: `data:application/pdf;base64,${bytesToBase64(bytes)}`,
    };
  }
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 8192));
  if (sample.includes(0)) {
    return { path: filePath, name, kind: "binary", size: bytes.byteLength };
  }
  const truncated = bytes.byteLength > MAX_TEXT_BYTES;
  const prefix = truncated ? bytes.subarray(0, MAX_TEXT_BYTES) : bytes;
  return {
    path: filePath,
    name,
    kind: extension === ".md" || extension === ".markdown" ? "markdown" : "text",
    size: bytes.byteLength,
    text: new TextDecoder().decode(prefix),
    ...(truncated ? { truncated: true } : {}),
  };
}

interface LiveMachineConnection {
  status: MachineConnectionStatus;
  connection?: HcConnection;
  hello?: HelloInfo;
  opening?: Promise<HcConnection>;
  lastError?: string;
  terminalCount?: number;
}

class NativeRemoteMachineManager {
  private readonly live = new Map<string, LiveMachineConnection>();
  private readonly store: NativeMeshStore;
  private readonly log: (message: string) => void;

  constructor(store: NativeMeshStore, log: (message: string) => void) {
    this.store = store;
    this.log = log;
  }

  listSummaries(): RemoteMachineSummary[] {
    return this.store.listMachines().map((stored) => {
      const state = this.live.get(stored.id);
      return {
        id: stored.id,
        hostId: stored.hostId,
        name: stored.name,
        fingerprint: this.store.fingerprintForEncodedKey(stored.noiseStaticPub),
        relayUrl: stored.relayUrl,
        status: state?.status ?? "disconnected",
        ...(state?.hello?.version ? { coreVersion: state.hello.version } : {}),
        ...(state?.hello?.core.name ? { coreName: state.hello.core.name } : {}),
        ...(state?.terminalCount !== undefined ? { terminalCount: state.terminalCount } : {}),
        ...(stored.lastConnectedAt ? { lastConnectedAt: stored.lastConnectedAt } : {}),
        ...(state?.lastError ? { lastError: state.lastError } : {}),
        addedAt: stored.addedAt,
      };
    });
  }

  getMachine(machineId: string): StoredRemoteMachine | undefined {
    return this.store.getMachine(machineId);
  }

  coreInfo(machineId: string): HelloInfo | undefined {
    return this.live.get(machineId)?.hello;
  }

  private codeRelayUrl(relayUrl?: string): string {
    return requireRelayUrl(relayUrl?.trim() || this.store.hostUplinkConfig.relayUrl);
  }

  async lookupCode(codeInput: string, relayUrl?: string): Promise<PairCodeLookupResult> {
    const relay = this.codeRelayUrl(relayUrl);
    const code = normalizePairingCode(codeInput);
    const record = await lookupPairSlot({ relayUrl: relay, code, fetch: nativeFetch });
    if (!record) {
      throw new Error("No host is currently pairing with that code on the relay (it may have expired).");
    }
    return {
      hostId: record.hostId,
      fingerprint: fingerprintOf(record.noiseStaticPub),
      relayUrl: relay,
    };
  }

  async pairByLink(input: {
    link: string;
    name?: string;
    relayUrl?: string;
    replace?: boolean;
  }): Promise<StoredRemoteMachine> {
    const parsed = parsePairingLink(input.link.trim());
    if (!parsed) {
      throw new Error("Invalid pairing link (expected doriface://pair#... or https://.../pair#...).");
    }
    const relayUrl = input.relayUrl?.trim() || parsed.relayUrl;
    const pairing: PairingSecret = {
      mode: "link",
      linkSecret: parsed.linkSecret,
      name: this.store.deviceName,
    };
    const secured = await this.dialSecure({
      hostId: parsed.hostId,
      hostKey: parsed.noiseStaticPub,
      relayUrl,
      pairing,
    });
    secured.close();
    const stored = this.store.upsertMachine({
      hostId: parsed.hostId,
      name: input.name?.trim() || `Host ${parsed.hostId.slice(0, 6)}`,
      noiseStaticPub: parsed.noiseStaticPub,
      signPub: parsed.signPub,
      relayUrl,
      replace: input.replace,
    });
    void this.connect(stored.id).catch(() => undefined);
    return stored;
  }

  async pairByCode(input: {
    code: string;
    fingerprint: string;
    name?: string;
    relayUrl?: string;
    replace?: boolean;
  }): Promise<StoredRemoteMachine> {
    const relayUrl = this.codeRelayUrl(input.relayUrl);
    const code = normalizePairingCode(input.code);
    const record = await lookupPairSlot({ relayUrl, code, fetch: nativeFetch });
    if (!record) {
      throw new Error("No host is currently pairing with that code on the relay (it may have expired).");
    }
    const typedFp = input.fingerprint.toUpperCase().replaceAll(/[\s-]/gu, "");
    const actualFp = fingerprintOf(record.noiseStaticPub);
    if (!/^[0-9A-F]{16,}$/u.test(typedFp) || !actualFp.replaceAll(" ", "").startsWith(typedFp)) {
      throw new Error(`Fingerprint mismatch. Expected prefix of ${actualFp}.`);
    }
    const pairing: PairingSecret = {
      mode: "code",
      code,
      name: this.store.deviceName,
    };
    const secured = await this.dialSecure({
      hostId: record.hostId,
      hostKey: record.noiseStaticPub,
      relayUrl,
      pairing,
      pairSlot: pairSlotOf(code),
    });
    secured.close();
    const stored = this.store.upsertMachine({
      hostId: record.hostId,
      name: input.name?.trim() || `Host ${record.hostId.slice(0, 6)}`,
      noiseStaticPub: record.noiseStaticPub,
      signPub: record.signPub,
      relayUrl,
      replace: input.replace,
    });
    void this.connect(stored.id).catch(() => undefined);
    return stored;
  }

  async connect(machineId: string): Promise<HcConnection> {
    const stored = this.store.getMachine(machineId);
    if (!stored) throw new Error(`Remote machine not found: ${machineId}`);
    let entry = this.live.get(machineId);
    if (!entry) {
      entry = { status: "disconnected" };
      this.live.set(machineId, entry);
    }
    if (entry.connection && entry.status === "connected") return entry.connection;
    if (entry.opening) return entry.opening;
    entry.status = "connecting";
    entry.lastError = undefined;
    const openTask = (async () => {
      const hostKey = base64urlDecode(stored.noiseStaticPub);
      const secured = await this.dialSecure({
        hostId: stored.hostId,
        hostKey,
        relayUrl: stored.relayUrl,
      });
      const hc = new HcConnection(() => byteLinkToHcTransport(secured), {
        timeoutMs: 15_000,
        onEnd: (kind, message) => {
          const current = this.live.get(machineId);
          if (current && current.connection === hc) {
            current.connection = undefined;
            current.status = kind === "closed" ? "disconnected" : "error";
            if (kind !== "closed") current.lastError = message;
          }
        },
      });
      const hello = await hc.hello();
      entry.connection = hc;
      entry.hello = hello;
      entry.status = "connected";
      entry.lastError = undefined;
      this.store.touchMachineConnected(machineId);
      try {
        const listed = await hc.call("terminal.list", {});
        entry.terminalCount = listed.terminals.length;
      } catch {
      }
      this.log(`connected to remote machine ${stored.name} (${stored.hostId}), hc ${hello.version}`);
      return hc;
    })();
    entry.opening = openTask.finally(() => {
      entry.opening = undefined;
    });
    try {
      return await entry.opening;
    } catch (error) {
      entry.status = "error";
      entry.lastError = errorMessage(error);
      throw error;
    }
  }

  disconnect(machineId: string): void {
    const entry = this.live.get(machineId);
    if (!entry) return;
    entry.connection?.close();
    entry.connection = undefined;
    entry.status = "disconnected";
    entry.lastError = undefined;
  }

  renameMachine(machineId: string, name: string): void {
    this.store.renameMachine(machineId, name);
  }

  removeMachine(machineId: string): void {
    this.disconnect(machineId);
    this.live.delete(machineId);
    this.store.removeMachine(machineId);
  }

  async listTerminals(machineId: string): Promise<RemoteTerminalSummary[]> {
    const hc = await this.connect(machineId);
    const listed = await hc.call("terminal.list", {});
    const entry = this.live.get(machineId);
    if (entry) entry.terminalCount = listed.terminals.length;
    return listed.terminals.map((terminal) => ({
      address: terminal.address,
      title: terminal.title || terminal.name || terminal.address,
      cwd: terminal.cwd,
      state: terminal.state,
      argv: terminal.argv,
      exitCode: terminal.exit_code,
      labels: terminal.labels ?? {},
    }));
  }

  async listFiles(machineId: string | undefined, directory?: string): Promise<RemoteFileListResult> {
    if (!machineId) return nativeListFiles(directory);
    const hc = await this.connect(machineId);
    const requested = directory?.trim() ?? "";
    const targetDir = requested === "~" ? "" : requested;
    const script = [
      "const fs=require('fs'),p=require('path'),os=require('os'),cp=require('child_process');",
      "const dir=process.argv[1]||os.homedir();",
      "const resolved=p.resolve(dir);",
      "const gitMap={};",
      "try{const out=cp.execFileSync('git',['status','--porcelain=v1'],{cwd:resolved,encoding:'utf8',timeout:3000});",
      "for(const line of out.split(/\\r?\\n/)){if(line.length<4)continue;const code=line.slice(0,2).trim();const rel=line.slice(3).trim();gitMap[rel]=code;}}catch{}",
      "const ents=fs.readdirSync(resolved,{withFileTypes:true}).filter(e=>e.name!=='.git'&&e.name!=='node_modules').slice(0,300);",
      "ents.sort((a,b)=>(a.isDirectory()===b.isDirectory()?a.name.localeCompare(b.name):a.isDirectory()?-1:1));",
      "const entries=ents.map(e=>{const full=p.join(resolved,e.name);let size;try{if(e.isFile())size=fs.statSync(full).size;}catch{};return{name:e.name,path:full,kind:e.isDirectory()?'directory':'file',size,gitStatus:gitMap[e.name]};});",
      "process.stdout.write(JSON.stringify({directory:resolved,entries,platform:process.platform==='win32'?'win32':'posix'}));",
    ].join("");
    const result = await hc.call("machine.exec", {
      argv: ["node", "-e", script, targetDir],
      timeout: 10,
    });
    if (result.code !== 0) {
      const stderr = decodeBase64Utf8(result.stderr).trim();
      throw new Error(stderr || `Remote file listing failed (exit ${result.code ?? "?"})`);
    }
    return JSON.parse(decodeBase64Utf8(result.stdout)) as RemoteFileListResult;
  }

  async readFile(machineId: string | undefined, filePath: string): Promise<RemoteFileContentResult> {
    if (!machineId) return nativeReadFile(filePath);
    const hc = await this.connect(machineId);
    const script = [
      "const fs=require('fs'),p=require('path');",
      "const target=p.resolve(process.argv[1]);",
      "const st=fs.statSync(target);",
      "if(!st.isFile())throw new Error('Not a file');",
      `const max=${MAX_READ_BYTES};`,
      "if(st.size>max)throw new Error('File exceeds 8 MB limit');",
      "const buf=fs.readFileSync(target);",
      "process.stdout.write(JSON.stringify({path:target,name:p.basename(target),size:st.size,b64:buf.toString('base64')}));",
    ].join("");
    const result = await hc.call("machine.exec", {
      argv: ["node", "-e", script, filePath],
      timeout: 15,
    });
    if (result.code !== 0) {
      const stderr = decodeBase64Utf8(result.stderr).trim();
      throw new Error(stderr || `Remote file read failed (exit ${result.code ?? "?"})`);
    }
    const parsed = JSON.parse(decodeBase64Utf8(result.stdout)) as {
      path: string;
      name: string;
      size: number;
      b64: string;
    };
    return classifyFileBytes(parsed.path, parsed.name, base64ToBytes(parsed.b64));
  }

  dispose(): void {
    for (const id of [...this.live.keys()]) this.disconnect(id);
    this.live.clear();
  }

  private async dialSecure(params: {
    hostId: string;
    hostKey: Uint8Array;
    relayUrl: string;
    pairing?: PairingSecret;
    pairSlot?: string;
  }): Promise<SecureLink> {
    const wsLink = await connectRelayClient({
      relayUrl: params.relayUrl,
      hostId: params.hostId,
      wakeClock: systemWakeClock,
      createSocket: nativeCreateSocket,
      ...(params.pairSlot ? { pairSlot: params.pairSlot } : {}),
    });
    try {
      return await secureLink(wsLink, {
        role: "initiator",
        hostId: params.hostId,
        staticKey: rawStaticKey(this.store.deviceKeyPair),
        remoteStatic: params.hostKey,
        ...(params.pairing ? { pairing: params.pairing } : {}),
        recordBatching: true,
      });
    } catch (error) {
      try {
        wsLink.close();
      } catch {
      }
      throw error;
    }
  }
}

interface ActiveSession {
  devicePub?: Uint8Array;
  close: () => void;
}

class NativeHostUplink {
  private pairingGuard?: PairingGuard;
  private uplink?: Uplink;
  private starting?: Promise<void>;
  private status: HostUplinkState["status"] = "stopped";
  private lastError?: string;
  private currentOffer?: PairingOffer;
  private offerTimer?: ReturnType<typeof setTimeout>;
  private readonly activeSessions = new Set<ActiveSession>();
  private readonly store: NativeMeshStore;
  private readonly openLocalHc: () => Promise<HcTransport>;
  private readonly log: (message: string) => void;

  constructor(
    store: NativeMeshStore,
    openLocalHc: () => Promise<HcTransport>,
    log: (message: string) => void,
  ) {
    this.store = store;
    this.openLocalHc = openLocalHc;
    this.log = log;
  }

  startIfEnabled(): void {
    const cfg = this.store.hostUplinkConfig;
    if (cfg.enabled && cfg.relayUrl !== "") void this.start(cfg.relayUrl);
  }

  setConfig(enabled: boolean, relayUrl?: string): HostUplinkState {
    if (enabled) requireRelayUrl(relayUrl ?? this.store.hostUplinkConfig.relayUrl);
    const next = this.store.setHostUplinkConfig({
      enabled,
      ...(relayUrl !== undefined ? { relayUrl } : {}),
    });
    this.stop();
    if (next.enabled) void this.start(next.relayUrl);
    return this.state();
  }

  async issuePairing(): Promise<HostUplinkState> {
    const cfg = this.store.hostUplinkConfig;
    requireRelayUrl(cfg.relayUrl);
    if (!cfg.enabled) {
      this.store.setHostUplinkConfig({ enabled: true });
      await this.start(cfg.relayUrl);
    } else if (!this.uplink) {
      await this.start(cfg.relayUrl);
    }
    const identity = this.store.hostIdentity;
    const offer = createPairingOffer();
    this.currentOffer = offer;
    this.pairingGuard = new PairingGuard(offer);
    if (this.offerTimer) clearTimeout(this.offerTimer);
    const ttlMs = Math.max(1000, offer.expiresAt - Date.now());
    this.offerTimer = setTimeout(() => {
      if (this.currentOffer === offer) void this.clearPairing();
    }, ttlMs);
    if (this.uplink) {
      try {
        await this.uplink.registerPairSlot(
          pairingSlotOf(offer.code),
          identity.noise.publicKey,
          offer.expiresAt,
        );
        this.lastError = undefined;
      } catch (error) {
        this.lastError = errorMessage(error);
        this.log(`registerPairSlot failed: ${this.lastError}`);
      }
    }
    return this.state();
  }

  async clearPairing(): Promise<HostUplinkState> {
    if (this.offerTimer) {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
    }
    const slot = this.currentOffer ? pairingSlotOf(this.currentOffer.code) : undefined;
    this.currentOffer = undefined;
    this.pairingGuard = undefined;
    if (this.uplink && slot) {
      await this.uplink.clearPairSlot(slot).catch(() => undefined);
    }
    return this.state();
  }

  revokeDevice(deviceId: string): HostUplinkState {
    const target = this.store.listPairedDevices().find((device) => device.id === deviceId);
    this.store.revokePairedDevice(deviceId);
    if (target) {
      for (const session of [...this.activeSessions]) {
        if (session.devicePub) {
          const fp = fingerprintOf(session.devicePub);
          if (fp === this.store.fingerprintForEncodedKey(target.publicKey)) session.close();
        }
      }
    }
    return this.state();
  }

  state(): HostUplinkState {
    const cfg = this.store.hostUplinkConfig;
    const identity = this.store.hostIdentity;
    const fp = fingerprintOf(identity.noise.publicKey);
    const offer =
      this.currentOffer && this.currentOffer.expiresAt > Date.now() ? this.currentOffer : undefined;
    const pairing: MeshPairingOfferView | undefined = offer
      ? {
          hostId: identity.hostId,
          fingerprint: fp,
          code: formatPairingCode(offer.code),
          deepLink: buildPairingDeepLink({
            hostId: identity.hostId,
            noiseStaticPub: identity.noise.publicKey,
            signPub: identity.sign.publicKey,
            linkSecret: offer.linkSecret,
            relayUrl: cfg.relayUrl,
          }),
          qrLink: buildPairingUrl({
            webOrigin: DEFAULT_PAIRING_WEB_ORIGIN,
            hostId: identity.hostId,
            noiseStaticPub: identity.noise.publicKey,
            signPub: identity.sign.publicKey,
            linkSecret: offer.linkSecret,
            relayUrl: cfg.relayUrl,
          }),
          relayUrl: cfg.relayUrl,
          expiresAt: new Date(offer.expiresAt).toISOString(),
        }
      : undefined;
    return {
      enabled: cfg.enabled,
      status: this.status,
      hostId: identity.hostId,
      fingerprint: fp,
      relayUrl: cfg.relayUrl,
      activeSessions: this.activeSessions.size,
      activeDeviceIds: this.activeDeviceIds(),
      ...(pairing ? { pairing } : {}),
      pairedDevices: this.store.listPairedDevices().map((device) => ({
        id: device.id,
        name: device.name,
        fingerprint: this.store.fingerprintForEncodedKey(device.publicKey),
        pairedAt: device.pairedAt,
        ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
      })),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  dispose(): void {
    this.stop();
  }

  private activeDeviceIds(): string[] {
    const ids = new Set<string>();
    for (const session of this.activeSessions) {
      const device = session.devicePub
        ? this.store.findPairedDeviceByKey(session.devicePub)
        : undefined;
      if (device) ids.add(device.id);
    }
    return [...ids];
  }

  private async start(relayUrl: string): Promise<void> {
    if (this.uplink) return;
    if (this.starting) return this.starting;
    const identity = this.store.hostIdentity;
    this.status = "connecting";
    this.lastError = undefined;
    this.starting = Uplink.start({
      relayUrl,
      signer: ed25519Signer(identity.sign.secretKey),
      wakeClock: systemWakeClock,
      createSocket: nativeCreateSocket,
      onSession: (session: SessionLink) => void this.handleSession(session),
      onState: (next: UplinkState) => this.handleUplinkState(next),
    })
      .then((uplink) => {
        this.uplink = uplink;
      })
      .catch((error: unknown) => {
        this.status = "error";
        this.lastError = errorMessage(error);
      })
      .finally(() => {
        this.starting = undefined;
      });
    await this.starting;
  }

  private stop(): void {
    if (this.offerTimer) {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
    }
    this.currentOffer = undefined;
    this.pairingGuard = undefined;
    for (const active of [...this.activeSessions]) active.close();
    this.activeSessions.clear();
    if (this.uplink) {
      this.uplink.stop();
      this.uplink = undefined;
    }
    this.status = "stopped";
  }

  private handleUplinkState(next: UplinkState): void {
    if (next.state === "connecting") {
      this.status = "connecting";
    } else if (next.state === "answered") {
      this.status = "connected";
      this.lastError = undefined;
      if (this.currentOffer && this.currentOffer.expiresAt > Date.now() && this.uplink) {
        const identity = this.store.hostIdentity;
        void this.uplink
          .registerPairSlot(
            pairingSlotOf(this.currentOffer.code),
            identity.noise.publicKey,
            this.currentOffer.expiresAt,
          )
          .catch(() => undefined);
      }
    } else if (next.state === "waiting") {
      this.status = "error";
      this.lastError = next.reason || `Relay disconnected (${next.code}), retrying...`;
    } else if (next.state === "stopped") {
      this.status = "stopped";
    }
  }

  private async handleSession(link: SessionLink): Promise<void> {
    const identity = this.store.hostIdentity;
    let pairedKind: SessionKind | undefined;
    let pairedName: string | undefined;
    const guardAtStart = this.pairingGuard;
    try {
      const secured = await secureLink(link, {
        role: "responder",
        hostId: identity.hostId,
        staticKey: rawStaticKey(identity.noise),
        recordBatching: true,
        authorize: (hello: ClientHello) => {
          if (hello.kind === SessionKind.Session) {
            const known = this.store.findPairedDeviceByKey(hello.remoteStatic);
            if (!known) {
              return { accept: false, closeCode: CloseCode.UnknownDevice, reason: "device not paired" };
            }
            this.store.touchPairedDevice(hello.remoteStatic);
            return { accept: true };
          }
          if (hello.kind === SessionKind.PairLink || hello.kind === SessionKind.PairCode) {
            const offer = guardAtStart?.claim();
            if (!offer) {
              return {
                accept: false,
                closeCode: CloseCode.UnknownDevice,
                reason: "no open pairing offer",
              };
            }
            pairedKind = hello.kind;
            pairedName = hello.name;
            return {
              accept: true,
              secret:
                hello.kind === SessionKind.PairLink
                  ? { mode: "link", linkSecret: offer.linkSecret }
                  : { mode: "code", code: offer.code },
            };
          }
          return { accept: false, closeCode: CloseCode.UnknownDevice, reason: "unsupported session kind" };
        },
      });
      if (pairedKind === SessionKind.PairLink || pairedKind === SessionKind.PairCode) {
        if (!guardAtStart?.use()) {
          secured.close();
          return;
        }
        const pairedLabel = pairedName ?? "Remote device";
        this.store.addOrUpdatePairedDevice(secured.remoteStatic, pairedLabel);
        this.log(`paired new device: ${pairedLabel}`);
        if (this.currentOffer) void this.clearPairing();
      }
      const hcTransport = await this.openLocalHc();
      const active: ActiveSession = {
        devicePub: secured.remoteStatic,
        close: () => undefined,
      };
      const closeBridge = bridgeSecureLinkToHcTransport(secured, hcTransport);
      active.close = () => {
        this.activeSessions.delete(active);
        closeBridge();
      };
      this.activeSessions.add(active);
      secured.onClose(() => {
        this.activeSessions.delete(active);
        this.store.touchPairedDevice(secured.remoteStatic);
      });
    } catch (error) {
      this.log(`incoming E2EE session rejected/closed: ${errorMessage(error)}`);
      try {
        link.close();
      } catch {
      }
    }
  }
}

interface ActiveForward {
  machineId: string;
  remotePort: number;
  forwardId: string;
  localUrl: string;
  localPort: number;
}

class NativePortForwarder {
  private readonly forwards = new Map<string, ActiveForward>();
  private readonly pending = new Map<string, Promise<{ localUrl: string; localPort: number }>>();
  private unlisten?: () => void;
  private readonly listenerReady: Promise<void>;
  private readonly machines: NativeRemoteMachineManager;
  private readonly log: (message: string) => void;

  constructor(machines: NativeRemoteMachineManager, log: (message: string) => void) {
    this.machines = machines;
    this.log = log;
    this.listenerReady = listenMeshForwardRequests((payload) => {
      void this.handleForwardRequest(payload);
    }).then((unlisten) => {
      this.unlisten = unlisten;
    });
  }

  async ensureForward(machineId: string, remotePort: number): Promise<{ localUrl: string; localPort: number }> {
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error(`Invalid remote port: ${remotePort}`);
    }
    const key = `${machineId}:${remotePort}`;
    const existing = this.forwards.get(key);
    if (existing) return { localUrl: existing.localUrl, localPort: existing.localPort };
    const pending = this.pending.get(key);
    if (pending) return pending;
    const task = (async () => {
      await this.listenerReady;
      const forwardId = `fwd-${crypto.randomUUID().slice(0, 8)}`;
      const info: NativeForwardInfo = await startNativeForward(forwardId, remotePort);
      this.forwards.set(key, {
        machineId,
        remotePort,
        forwardId,
        localUrl: info.localUrl,
        localPort: info.localPort,
      });
      return { localUrl: info.localUrl, localPort: info.localPort };
    })();
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      this.pending.delete(key);
    }
  }

  async resolveUrlForMachine(
    rawUrl: string,
    machineId?: string,
  ): Promise<{ url: string; remoteLabel?: string }> {
    if (!machineId) return { url: rawUrl };
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { url: rawUrl };
    }
    const isLocalhost =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!isLocalhost || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return { url: rawUrl };
    }
    const remotePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const { localPort } = await this.ensureForward(machineId, remotePort);
    const machine = this.machines.getMachine(machineId);
    const rewritten = new URL(parsed.toString());
    rewritten.protocol = "http:";
    rewritten.hostname = "127.0.0.1";
    rewritten.port = String(localPort);
    return {
      url: rewritten.toString(),
      remoteLabel: `${machine?.name ?? machineId} · localhost:${remotePort}`,
    };
  }

  dispose(): void {
    for (const forward of this.forwards.values()) {
      void stopNativeForward(forward.forwardId);
    }
    this.forwards.clear();
    this.unlisten?.();
    this.unlisten = undefined;
  }

  private async handleForwardRequest(payload: MeshForwardRequestPayload): Promise<void> {
    const forwardId = optionalString(payload.forwardId);
    const requestId = optionalString(payload.requestId);
    if (!forwardId || !requestId) return;
    const forward = [...this.forwards.values()].find((entry) => entry.forwardId === forwardId);
    if (!forward) {
      await this.sendForwardError(requestId, "Remote tunnel is not active");
      return;
    }
    try {
      const bodyB64 = typeof payload.bodyB64 === "string" ? payload.bodyB64 : "";
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(payload.headers ?? {})) {
        if (key.toLowerCase() === "host") continue;
        if (typeof value === "string") headers[key] = value;
        else if (Array.isArray(value)) headers[key] = value.join(", ");
      }
      const proxyInput = JSON.stringify({
        method: payload.method ?? "GET",
        path: payload.path ?? "/",
        headers,
        bodyB64,
        port: forward.remotePort,
      });
      const script = [
        "const http=require('http');",
        "let raw='';process.stdin.setEncoding('utf8');",
        "process.stdin.on('data',c=>raw+=c);",
        "process.stdin.on('end',()=>{",
        "const q=JSON.parse(raw);",
        "const r=http.request({hostname:'127.0.0.1',port:q.port,path:q.path,method:q.method,headers:q.headers},rs=>{",
        "const bufs=[];rs.on('data',d=>bufs.push(d));",
        "rs.on('end',()=>{process.stdout.write(JSON.stringify({status:rs.statusCode||200,headers:rs.headers,bodyB64:Buffer.concat(bufs).toString('base64')}));});",
        "});",
        "r.on('error',e=>{process.stdout.write(JSON.stringify({status:502,headers:{'content-type':'text/plain'},bodyB64:Buffer.from('Remote localhost error: '+e.message).toString('base64')}));});",
        "if(q.bodyB64)r.write(Buffer.from(q.bodyB64,'base64'));r.end();});",
      ].join("");
      const hc = await this.machines.connect(forward.machineId);
      const execRes = await hc.call(
        "machine.exec",
        { argv: ["node", "-e", script], input: proxyInput, timeout: 15 },
        20_000,
      );
      if (execRes.code !== 0) {
        const stderr = decodeBase64Utf8(execRes.stderr);
        await this.sendForwardError(
          requestId,
          `Remote tunnel error: ${stderr || `exit ${execRes.code ?? "?"}`}`,
        );
        return;
      }
      const reply = JSON.parse(decodeBase64Utf8(execRes.stdout)) as {
        status: number;
        headers: Record<string, string | string[]>;
        bodyB64: string;
      };
      const outHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(reply.headers ?? {})) {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection" || lower === "content-length") {
          continue;
        }
        outHeaders[key] = value;
      }
      const body = base64ToBytes(reply.bodyB64 ?? "");
      await replyNativeForward(requestId, reply.status ?? 200, outHeaders, body);
    } catch (error) {
      this.log(`remote tunnel request failed: ${errorMessage(error)}`);
      await this.sendForwardError(requestId, errorMessage(error));
    }
  }

  private async sendForwardError(requestId: string, message: string): Promise<void> {
    const body = new TextEncoder().encode(message);
    await replyNativeForward(
      requestId,
      502,
      { "content-type": "text/plain; charset=utf-8" },
      body,
    ).catch((error) => {
      this.log(`remote tunnel reply failed: ${errorMessage(error)}`);
    });
  }
}

export function createTauriMeshBridge(options: TauriMeshOptions = {}): TauriMeshBridge {
  const log = options.log ?? ((message: string) => console.log(`peacock-mesh: ${message}`));
  let store: NativeMeshStore | undefined;
  let ledger: NativeMeshLedger | undefined;
  let machines: NativeRemoteMachineManager | undefined;
  let uplink: NativeHostUplink | undefined;
  let portForwarder: NativePortForwarder | undefined;
  let initPromise: Promise<void> | undefined;

  const openLocalHc = async (): Promise<HcTransport> => {
    if (options.openLocalHc) return options.openLocalHc();
    return createLocalHcTransport();
  };

  const initialize = async (): Promise<void> => {
    const openedStore = await NativeMeshStore.open(log);
    const openedLedger = await NativeMeshLedger.open(openedStore, log);
    const openedMachines = new NativeRemoteMachineManager(openedStore, log);
    const openedUplink = new NativeHostUplink(openedStore, openLocalHc, log);
    const openedForwarder = new NativePortForwarder(openedMachines, log);
    store = openedStore;
    ledger = openedLedger;
    machines = openedMachines;
    uplink = openedUplink;
    portForwarder = openedForwarder;
  };

  const ensureReady = (): Promise<void> => {
    if (!initPromise) {
      initPromise = initialize().then(() => {
        uplink?.startIfEnabled();
      });
      const pending = initPromise;
      void pending.catch((error) => {
        if (initPromise === pending) initPromise = undefined;
        log(`mesh initialization failed: ${errorMessage(error)}`);
      });
    }
    return initPromise;
  };

  const buildState = (): MeshState => {
    if (!store || !ledger || !machines || !uplink) {
      throw new Error("Mesh is not initialized");
    }
    return {
      deviceName: store.deviceName,
      defaultRelayUrl: "",
      machines: machines.listSummaries(),
      hostUplink: uplink.state(),
      ledger: ledger.summary(),
      ...(store.legacyRelaySwitchedOff ? { relayNotice: "legacy-default-off" as const } : {}),
    };
  };

  const bridge: TauriMeshBridge = {
    initialize: ensureReady,

    async getState(): Promise<MeshState> {
      await ensureReady();
      return buildState();
    },

    async pairByLink(input): Promise<MeshState> {
      await ensureReady();
      const link = asString(input?.link, "link");
      await machines!.pairByLink({
        link,
        name: optionalString(input?.name),
        relayUrl: optionalString(input?.relayUrl),
        replace: input?.replace === true,
      });
      await store!.flush();
      return buildState();
    },

    async lookupCode(input): Promise<PairCodeLookupResult> {
      await ensureReady();
      return machines!.lookupCode(asString(input?.code, "code"), optionalString(input?.relayUrl));
    },

    async pairByCode(input): Promise<MeshState> {
      await ensureReady();
      await machines!.pairByCode({
        code: asString(input?.code, "code"),
        fingerprint: asString(input?.fingerprint, "fingerprint"),
        name: optionalString(input?.name),
        relayUrl: optionalString(input?.relayUrl),
        replace: input?.replace === true,
      });
      await store!.flush();
      return buildState();
    },

    async connectMachine(rawMachineId): Promise<MeshState> {
      await ensureReady();
      await machines!.connect(asString(rawMachineId, "machineId"));
      await store!.flush();
      return buildState();
    },

    async disconnectMachine(rawMachineId): Promise<MeshState> {
      await ensureReady();
      machines!.disconnect(asString(rawMachineId, "machineId"));
      return buildState();
    },

    async renameMachine(rawMachineId, rawName): Promise<MeshState> {
      await ensureReady();
      machines!.renameMachine(
        asString(rawMachineId, "machineId"),
        asString(rawName, "name"),
      );
      await store!.flush();
      return buildState();
    },

    async removeMachine(rawMachineId): Promise<MeshState> {
      await ensureReady();
      machines!.removeMachine(asString(rawMachineId, "machineId"));
      await store!.flush();
      return buildState();
    },

    async listTerminals(rawMachineId): Promise<RemoteTerminalSummary[]> {
      await ensureReady();
      return machines!.listTerminals(asString(rawMachineId, "machineId"));
    },

    async connectRemoteTerminal(rawMachineId) {
      await ensureReady();
      const machineId = asString(rawMachineId, "machineId");
      const machine = machines!.getMachine(machineId);
      if (!machine) throw new Error("Remote machine not found");
      const hc = await machines!.connect(machineId);
      const coreId = machines!.coreInfo(machineId)?.core.id ?? machineId;
      return { hc, coreId, machineId, machineName: machine.name };
    },

    async openRemoteTerminal(input): Promise<{ sessionId: string; machineId: string }> {
      await ensureReady();
      const machineId = asString(input?.machineId, "machineId");
      const machine = machines!.getMachine(machineId);
      if (!machine) throw new Error("Remote machine not found");
      const hc = await machines!.connect(machineId);
      const coreId = machines!.coreInfo(machineId)?.core.id ?? machineId;
      const terminalAddress = optionalString(input.terminalAddress);
      if (!options.createRemoteTerminal) {
        throw new Error(
          "Remote terminal sessions are not available in the native runtime. Wire createRemoteTerminal in src/native-main.tsx.",
        );
      }
      let terminal: RemoteTerminalDescriptor | undefined;
      if (terminalAddress) {
        const listed = await hc.call("terminal.list", {}).catch(() => ({ terminals: [] }));
        const remoteTerm = listed.terminals.find((item) => item.address === terminalAddress);
        if (remoteTerm) {
          terminal = {
            address: remoteTerm.address,
            ...(remoteTerm.title ? { title: remoteTerm.title } : {}),
            ...(remoteTerm.name ? { name: remoteTerm.name } : {}),
            ...(remoteTerm.cwd ? { cwd: remoteTerm.cwd } : {}),
            ...(remoteTerm.argv ? { argv: remoteTerm.argv } : {}),
            ...(remoteTerm.state ? { state: remoteTerm.state } : {}),
            ...(remoteTerm.exit_code !== undefined ? { exit_code: remoteTerm.exit_code } : {}),
            ...(remoteTerm.labels ? { labels: remoteTerm.labels } : {}),
          };
        }
      }
      const title = terminalAddress
        ? input.title?.trim() ||
          `${machine.name} · ${terminal?.title || terminal?.name || terminalAddress}`
        : input.title?.trim() || `${machine.name} · Terminal`;
      const workspace = input.cwd?.trim() || terminal?.cwd || "~";
      const remoteArgv =
        Array.isArray(input.argv) && input.argv.length > 0 ? [...input.argv] : undefined;
      const created = await options.createRemoteTerminal({
        input: { ...input, machineId, ...(terminalAddress ? { terminalAddress } : {}) },
        machine,
        hc,
        coreId,
        title,
        workspace,
        ...(terminalAddress ? { terminalAddress } : {}),
        ...(remoteArgv ? { remoteArgv } : {}),
        ...(terminal ? { terminal } : {}),
      });
      emitRemoteTerminalsChanged();
      return { sessionId: created.sessionId, machineId };
    },

    async listFiles(input): Promise<RemoteFileListResult> {
      await ensureReady();
      return machines!.listFiles(optionalString(input?.machineId), optionalString(input?.directory));
    },

    async readFile(input): Promise<RemoteFileContentResult> {
      await ensureReady();
      return machines!.readFile(
        optionalString(input?.machineId),
        asString(input?.filePath, "filePath"),
      );
    },

    async setHostUplink(input): Promise<MeshState> {
      await ensureReady();
      uplink!.setConfig(input?.enabled === true, optionalString(input?.relayUrl));
      await store!.flush();
      return buildState();
    },

    async issueHostPairing(): Promise<MeshState> {
      await ensureReady();
      await uplink!.issuePairing();
      await store!.flush();
      return buildState();
    },

    async clearHostPairing(): Promise<MeshState> {
      await ensureReady();
      await uplink!.clearPairing();
      return buildState();
    },

    async revokePairedDevice(rawDeviceId): Promise<MeshState> {
      await ensureReady();
      uplink!.revokeDevice(asString(rawDeviceId, "deviceId"));
      await store!.flush();
      return buildState();
    },

    async dismissRelayNotice(): Promise<MeshState> {
      await ensureReady();
      store!.dismissLegacyRelayNotice();
      await store!.flush();
      return buildState();
    },

    async foundMesh(rawName?: string): Promise<MeshState> {
      await ensureReady();
      ledger!.foundMesh(optionalString(rawName));
      await ledger!.flush();
      return buildState();
    },

    async revokeMeshMember(input): Promise<MeshState> {
      await ensureReady();
      const signPub = asString(input?.signPub, "signPub");
      const reason =
        input?.reason === "compromised" || input?.reason === "leave" ? input.reason : "revoke";
      ledger!.revokeMember(signPub, reason);
      await ledger!.flush();
      return buildState();
    },

    async renameMeshMember(input): Promise<MeshState> {
      await ensureReady();
      ledger!.renameMember(
        asString(input?.signPub, "signPub"),
        asString(input?.name, "name"),
      );
      await ledger!.flush();
      return buildState();
    },

    async leaveMesh(): Promise<MeshState> {
      await ensureReady();
      ledger!.leaveMesh();
      await ledger!.flush();
      return buildState();
    },

    async exportMeshRecords(): Promise<string> {
      await ensureReady();
      return JSON.stringify(ledger!.allRecords, null, 2);
    },

    async mergeMeshRecords(rawRecordsJson): Promise<{ added: number; state: MeshState }> {
      await ensureReady();
      const json = asString(rawRecordsJson, "recordsJson");
      const parsed = JSON.parse(json) as unknown;
      if (!Array.isArray(parsed)) throw new Error("Expected a JSON array of signed mesh records");
      const { added } = ledger!.mergeRecords(parsed);
      await ledger!.flush();
      return { added, state: buildState() };
    },

    async resolveBrowserUrl(input): Promise<{ url: string; remoteLabel?: string }> {
      await ensureReady();
      return portForwarder!.resolveUrlForMachine(
        asString(input?.url, "url"),
        optionalString(input?.machineId),
      );
    },

    dispose(): void {
      uplink?.dispose();
      machines?.dispose();
      portForwarder?.dispose();
    },
  };

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => bridge.dispose());
  }
  void ensureReady().catch(() => undefined);
  return bridge;
}
