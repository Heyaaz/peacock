import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type {
  MachineConnectionStatus,
  PairCodeLookupResult,
  RemoteFileContentResult,
  RemoteFileEntry,
  RemoteFileListResult,
  RemoteMachineSummary,
  RemoteTerminalSummary,
} from "../../shared/mesh-ipc.js";
import {
  base64urlDecode,
  fingerprintOf,
  normalizePairingCode,
  parsePairingLink,
  rawStaticKey,
  secureLink,
  type PairingSecret,
  type SecureLink,
} from "../doriterm/crypto/index.js";
import {
  connectRelayClient,
  lookupPairSlot,
  pairSlotOf,
  systemWakeClock,
} from "../doriterm/relay-client/index.js";
import { HcConnection, type HelloInfo } from "../herdr-core/connection.js";
import { byteLinkToHcTransport } from "./byte-link-transport.js";
import type { MeshStore, StoredRemoteMachine } from "./mesh-store.js";
import { requireRelayUrl } from "./relay-required.js";

const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;

interface LiveMachineConnection {
  status: MachineConnectionStatus;
  connection?: HcConnection;
  hello?: HelloInfo;
  opening?: Promise<HcConnection>;
  lastError?: string;
  terminalCount?: number;
}

/**
 * Manages outgoing E2EE connections from Peacock to paired remote machines
 * (e.g., a home Windows PC running `doriface-host`, or a home Mac running Peacock/doriface-host).
 */
export class RemoteMachineManager {
  private readonly live = new Map<string, LiveMachineConnection>();
  private readonly log: (message: string) => void;

  constructor(
    private readonly store: MeshStore,
    options: { log?: (message: string) => void } = {},
  ) {
    this.log = options.log ?? ((msg) => console.log(`peacock-mesh: ${msg}`));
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

  /**
   * The relay a typed code is looked up on when the user names none: the relay this Peacock's own host uplink uses.
   * Someone who moved their host to a private relay pairs on that relay too, so an empty field must not send the
   * lookup anywhere else. With neither there is no relay to ask (#293), and the person has to enter one.
   */
  private codeRelayUrl(relayUrl?: string): string {
    return requireRelayUrl(relayUrl?.trim() || this.store.hostUplinkConfig.relayUrl);
  }

  async lookupCode(codeInput: string, relayUrl?: string): Promise<PairCodeLookupResult> {
    // The relay is checked first: a missing address is the thing the person has to fix before the code matters.
    const relay = this.codeRelayUrl(relayUrl);
    const code = normalizePairingCode(codeInput);
    const record = await lookupPairSlot({ relayUrl: relay, code });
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
    // Establish an IK session right away so the machine shows live status.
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
    const record = await lookupPairSlot({ relayUrl, code });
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
    if (entry.connection && entry.status === "connected") {
      return entry.connection;
    }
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
        // optional metadata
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
      entry.lastError = error instanceof Error ? error.message : String(error);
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

  coreInfo(machineId: string): HelloInfo | undefined {
    return this.live.get(machineId)?.hello;
  }

  async listTerminals(machineId: string): Promise<RemoteTerminalSummary[]> {
    const hc = await this.connect(machineId);
    const listed = await hc.call("terminal.list", {});
    const entry = this.live.get(machineId);
    if (entry) entry.terminalCount = listed.terminals.length;
    return listed.terminals.map((t) => ({
      address: t.address,
      title: t.title || t.name || t.address,
      cwd: t.cwd,
      state: t.state,
      argv: t.argv,
      exitCode: t.exit_code,
      labels: t.labels ?? {},
    }));
  }

  /**
   * Lists directory entries (and git change markers when available) on either the local Mac
   * (`machineId === undefined`) or any connected remote machine via `herdr-core` `machine.exec`.
   */
  async listFiles(machineId: string | undefined, directory?: string): Promise<RemoteFileListResult> {
    if (!machineId) {
      return listLocalFiles(directory);
    }
    const hc = await this.connect(machineId);
    const requested = directory?.trim() ?? "";
    // A remote session created without a cwd keeps "~", which p.resolve would
    // turn into a literal directory named "~"; an empty target means home there.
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
    const res = await hc.call("machine.exec", {
      argv: ["node", "-e", script, targetDir],
      timeout: 10,
    });
    if (res.code !== 0) {
      const err = Buffer.from(res.stderr, "base64").toString("utf8").trim();
      throw new Error(err || `Remote file listing failed (exit ${res.code ?? "?"})`);
    }
    const raw = Buffer.from(res.stdout, "base64").toString("utf8");
    return JSON.parse(raw) as RemoteFileListResult;
  }

  /**
   * Reads a file for read-only viewing (code, markdown, image, PDF up to 8 MB) on either
   * the local Mac or a connected remote machine over the E2EE `herdr-core` link.
   */
  async readFile(machineId: string | undefined, filePath: string): Promise<RemoteFileContentResult> {
    if (!machineId) {
      return readLocalFile(filePath);
    }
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
    const res = await hc.call("machine.exec", {
      argv: ["node", "-e", script, filePath],
      timeout: 15,
    });
    if (res.code !== 0) {
      const err = Buffer.from(res.stderr, "base64").toString("utf8").trim();
      throw new Error(err || `Remote file read failed (exit ${res.code ?? "?"})`);
    }
    const parsed = JSON.parse(Buffer.from(res.stdout, "base64").toString("utf8")) as {
      path: string;
      name: string;
      size: number;
      b64: string;
    };
    return classifyFileBuffer(parsed.path, parsed.name, Buffer.from(parsed.b64, "base64"));
  }

  dispose(): void {
    for (const id of [...this.live.keys()]) {
      this.disconnect(id);
    }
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
        // ignore
      }
      throw error;
    }
  }
}

function listLocalFiles(directory?: string): RemoteFileListResult {
  const resolved = path.resolve(directory?.trim() || process.cwd());
  const raw = readdirSync(resolved, { withFileTypes: true })
    .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
    .slice(0, 300);
  raw.sort((a, b) =>
    a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1,
  );
  const entries: RemoteFileEntry[] = raw.map((entry) => {
    const full = path.join(resolved, entry.name);
    let size: number | undefined;
    if (entry.isFile()) {
      try {
        size = statSync(full).size;
      } catch {
        // ignore
      }
    }
    return {
      name: entry.name,
      path: full,
      kind: entry.isDirectory() ? "directory" : "file",
      ...(size !== undefined ? { size } : {}),
    };
  });
  return {
    directory: resolved,
    entries,
    platform: process.platform === "win32" ? "win32" : "posix",
  };
}

function readLocalFile(filePath: string): RemoteFileContentResult {
  const resolved = path.resolve(filePath);
  const st = statSync(resolved);
  if (!st.isFile()) throw new Error("Selected path is not a file");
  if (st.size > MAX_READ_BYTES) throw new Error("File exceeds 8 MB read-only viewer limit");
  return classifyFileBuffer(resolved, path.basename(resolved), readFileSync(resolved));
}

function classifyFileBuffer(
  filePath: string,
  name: string,
  buf: Buffer,
): RemoteFileContentResult {
  const ext = path.extname(name).toLowerCase();
  const imageMime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
  };
  if (imageMime[ext]) {
    return {
      path: filePath,
      name,
      kind: "image",
      mimeType: imageMime[ext],
      size: buf.byteLength,
      dataUrl: `data:${imageMime[ext]};base64,${buf.toString("base64")}`,
    };
  }
  if (ext === ".pdf") {
    return {
      path: filePath,
      name,
      kind: "pdf",
      mimeType: "application/pdf",
      size: buf.byteLength,
      dataUrl: `data:application/pdf;base64,${buf.toString("base64")}`,
    };
  }
  // Check for NUL bytes to detect binary files
  const sample = buf.subarray(0, Math.min(buf.byteLength, 8192));
  if (sample.includes(0)) {
    return {
      path: filePath,
      name,
      kind: "binary",
      size: buf.byteLength,
    };
  }
  const truncated = buf.byteLength > MAX_TEXT_BYTES;
  const text = (truncated ? buf.subarray(0, MAX_TEXT_BYTES) : buf).toString("utf8");
  return {
    path: filePath,
    name,
    kind: ext === ".md" || ext === ".markdown" ? "markdown" : "text",
    size: buf.byteLength,
    text,
    ...(truncated ? { truncated: true } : {}),
  };
}
