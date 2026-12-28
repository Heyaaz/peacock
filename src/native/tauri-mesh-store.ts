import type { MeshLedgerMember, MeshLedgerSummary } from "../../shared/mesh-ipc";
import {
  base64urlDecode,
  base64urlEncode,
} from "../../core/doriterm/crypto/encoding.js";
import {
  generateHostIdentity,
  generateX25519,
  hostIdOf,
  hostIdentityFromSecrets,
  x25519FromSecret,
  type HostIdentity,
  type KeyPair,
} from "../../core/doriterm/crypto/identity.js";
import {
  hashOf,
  mergeAtDoor,
  meshIdOf,
  parseRecord,
  signCard,
  signRecord,
  viewOf,
  type CardBody,
  type RecordBody,
  type RevokeReason,
  type Signed,
} from "../../core/doriterm/mesh/index.js";
import { nativeHostInfo, fingerprintOf } from "./tauri-mesh-native";
import { nativeStoreRead, nativeStoreWrite } from "./native-bridge";

const MESH_STORE_FILE = "doriterm-mesh.json";
const MESH_LEDGER_FILE = "doriterm-mesh-ledger.json";
const LEGACY_DEFAULT_RELAY_URL = "https://relay-doriface.omo.dev";

export interface StoredRemoteMachine {
  id: string;
  hostId: string;
  name: string;
  noiseStaticPub: string;
  signPub?: string;
  relayUrl: string;
  addedAt: string;
  lastConnectedAt?: string;
}

export interface StoredPairedDevice {
  id: string;
  name: string;
  publicKey: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export interface StoredHostUplinkConfig {
  enabled: boolean;
  relayUrl: string;
}

interface PersistedMeshState {
  version: 1;
  deviceName: string;
  deviceSecretKey: string;
  hostSignSecret: string;
  hostNoiseSecret: string;
  hostUplink: StoredHostUplinkConfig;
  legacyDefaultRelayCleared?: true;
  legacyRelaySwitchedOff?: true;
  machines: StoredRemoteMachine[];
  pairedDevices: StoredPairedDevice[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLegacyDefault(relayUrl: string): boolean {
  return relayUrl.replace(/\/+$/u, "").toLowerCase() === LEGACY_DEFAULT_RELAY_URL;
}

function isStoredMachine(value: unknown): value is StoredRemoteMachine {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.hostId === "string" &&
    typeof value.name === "string" &&
    typeof value.noiseStaticPub === "string" &&
    typeof value.relayUrl === "string" &&
    typeof value.addedAt === "string" &&
    (value.signPub === undefined || typeof value.signPub === "string") &&
    (value.lastConnectedAt === undefined || typeof value.lastConnectedAt === "string")
  );
}

function isStoredPairedDevice(value: unknown): value is StoredPairedDevice {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.publicKey === "string" &&
    typeof value.pairedAt === "string" &&
    (value.lastSeenAt === undefined || typeof value.lastSeenAt === "string")
  );
}

function isSignedRecord(value: unknown): value is Signed {
  return isRecord(value) && typeof value.body === "string" && typeof value.sig === "string";
}

function defaultDeviceName(hostname: string): string {
  const host = hostname.replace(/\.local$/iu, "").trim();
  return host ? `Themis (${host})` : "Themis";
}

function createInitialState(deviceName: string): PersistedMeshState {
  const device = generateX25519();
  const host = generateHostIdentity();
  return {
    version: 1,
    deviceName,
    deviceSecretKey: base64urlEncode(device.secretKey),
    hostSignSecret: base64urlEncode(host.sign.secretKey),
    hostNoiseSecret: base64urlEncode(host.noise.secretKey),
    hostUplink: { enabled: false, relayUrl: "" },
    legacyDefaultRelayCleared: true,
    machines: [],
    pairedDevices: [],
  };
}

export class NativeMeshStore {
  private persistChain: Promise<void> = Promise.resolve();
  private writeError: Error | undefined;
  private readonly state: PersistedMeshState;
  private readonly log: (message: string) => void;

  private constructor(state: PersistedMeshState, log: (message: string) => void) {
    this.state = state;
    this.log = log;
  }

  static async open(log?: (message: string) => void): Promise<NativeMeshStore> {
    const logger = log ?? ((message: string) => console.log(`themis-mesh: ${message}`));
    const raw = await nativeStoreRead(MESH_STORE_FILE);
    if (raw === null) {
      const { hostname } = await nativeHostInfo();
      const store = new NativeMeshStore(createInitialState(defaultDeviceName(hostname)), logger);
      store.enqueuePersist();
      await store.flush();
      return store;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("doriterm-mesh.json is not valid JSON; refusing to overwrite it");
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.deviceSecretKey !== "string" ||
      typeof parsed.hostSignSecret !== "string" ||
      typeof parsed.hostNoiseSecret !== "string"
    ) {
      throw new Error("doriterm-mesh.json has an unsupported schema; refusing to overwrite it");
    }
    const rawMachines = parsed.machines === undefined ? [] : parsed.machines;
    const rawPairedDevices = parsed.pairedDevices === undefined ? [] : parsed.pairedDevices;
    if (!Array.isArray(rawMachines) || !rawMachines.every(isStoredMachine)) {
      throw new Error("doriterm-mesh.json contains invalid machine records; refusing to overwrite it");
    }
    if (!Array.isArray(rawPairedDevices) || !rawPairedDevices.every(isStoredPairedDevice)) {
      throw new Error("doriterm-mesh.json contains invalid paired devices; refusing to overwrite it");
    }
    const hostUplinkRaw = isRecord(parsed.hostUplink) ? parsed.hostUplink : {};
    const loaded: PersistedMeshState = {
      version: 1,
      deviceName:
        typeof parsed.deviceName === "string" && parsed.deviceName.trim()
          ? parsed.deviceName
          : "Themis",
      deviceSecretKey: parsed.deviceSecretKey,
      hostSignSecret: parsed.hostSignSecret,
      hostNoiseSecret: parsed.hostNoiseSecret,
      hostUplink: {
        enabled: hostUplinkRaw.enabled === true,
        relayUrl:
          typeof hostUplinkRaw.relayUrl === "string" ? hostUplinkRaw.relayUrl.trim() : "",
      },
      legacyDefaultRelayCleared: true,
      ...(parsed.legacyRelaySwitchedOff === true ? { legacyRelaySwitchedOff: true as const } : {}),
      machines: rawMachines.map((machine) => ({ ...machine })),
      pairedDevices: rawPairedDevices.map((device) => ({ ...device })),
    };
    let needsPersist = false;
    if (/^Peacock(?: \(.*\))?$/u.test(loaded.deviceName)) {
      loaded.deviceName = loaded.deviceName.replace("Peacock", "Themis");
      needsPersist = true;
    }
    if (parsed.legacyDefaultRelayCleared !== true) {
      if (isLegacyDefault(loaded.hostUplink.relayUrl)) {
        if (loaded.hostUplink.enabled) loaded.legacyRelaySwitchedOff = true;
        loaded.hostUplink = { enabled: false, relayUrl: "" };
      }
      needsPersist = true;
    }
    const store = new NativeMeshStore(loaded, logger);
    if (needsPersist) {
      store.enqueuePersist();
      await store.flush();
    }
    return store;
  }

  async flush(): Promise<void> {
    await this.persistChain;
    if (this.writeError) throw this.writeError;
  }

  get deviceName(): string {
    return this.state.deviceName;
  }

  get deviceKeyPair(): KeyPair {
    return x25519FromSecret(base64urlDecode(this.state.deviceSecretKey));
  }

  get hostIdentity(): HostIdentity {
    return hostIdentityFromSecrets(
      base64urlDecode(this.state.hostSignSecret),
      base64urlDecode(this.state.hostNoiseSecret),
    );
  }

  get hostUplinkConfig(): StoredHostUplinkConfig {
    return { ...this.state.hostUplink };
  }

  setHostUplinkConfig(patch: Partial<StoredHostUplinkConfig>): StoredHostUplinkConfig {
    this.state.hostUplink = {
      enabled: patch.enabled ?? this.state.hostUplink.enabled,
      relayUrl: (patch.relayUrl ?? this.state.hostUplink.relayUrl).trim(),
    };
    if (this.state.hostUplink.enabled) delete this.state.legacyRelaySwitchedOff;
    this.enqueuePersist();
    return { ...this.state.hostUplink };
  }

  get legacyRelaySwitchedOff(): boolean {
    return this.state.legacyRelaySwitchedOff === true;
  }

  dismissLegacyRelayNotice(): void {
    if (this.state.legacyRelaySwitchedOff !== true) return;
    delete this.state.legacyRelaySwitchedOff;
    this.enqueuePersist();
  }

  listMachines(): StoredRemoteMachine[] {
    return this.state.machines.map((machine) => ({ ...machine }));
  }

  getMachine(id: string): StoredRemoteMachine | undefined {
    const found = this.state.machines.find((machine) => machine.id === id);
    return found ? { ...found } : undefined;
  }

  getMachineByHostId(hostId: string): StoredRemoteMachine | undefined {
    const found = this.state.machines.find((machine) => machine.hostId === hostId);
    return found ? { ...found } : undefined;
  }

  upsertMachine(input: {
    hostId: string;
    name: string;
    noiseStaticPub: Uint8Array;
    signPub?: Uint8Array;
    relayUrl: string;
    replace?: boolean;
  }): StoredRemoteMachine {
    const encodedNoise = base64urlEncode(input.noiseStaticPub);
    const encodedSign = input.signPub ? base64urlEncode(input.signPub) : undefined;
    const existing = this.state.machines.find((machine) => machine.hostId === input.hostId);
    const now = new Date().toISOString();
    if (existing) {
      const keyChanged = existing.noiseStaticPub !== encodedNoise;
      const relayChanged = existing.relayUrl !== input.relayUrl;
      if ((keyChanged || relayChanged) && !input.replace) {
        throw new Error(
          `Host ${input.hostId} is already paired with a different key or relay. Enable replace to overwrite it.`,
        );
      }
      existing.name = input.name.trim() || existing.name;
      existing.noiseStaticPub = encodedNoise;
      if (encodedSign) existing.signPub = encodedSign;
      existing.relayUrl = input.relayUrl;
      existing.lastConnectedAt = now;
      this.enqueuePersist();
      return { ...existing };
    }
    const created: StoredRemoteMachine = {
      id: `machine-${crypto.randomUUID().slice(0, 8)}`,
      hostId: input.hostId,
      name: input.name.trim() || input.hostId.slice(0, 8),
      noiseStaticPub: encodedNoise,
      ...(encodedSign ? { signPub: encodedSign } : {}),
      relayUrl: input.relayUrl,
      addedAt: now,
      lastConnectedAt: now,
    };
    this.state.machines = [created, ...this.state.machines];
    this.enqueuePersist();
    return { ...created };
  }

  renameMachine(id: string, name: string): StoredRemoteMachine {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Machine name cannot be empty");
    const found = this.state.machines.find((machine) => machine.id === id);
    if (!found) throw new Error("Remote machine not found");
    found.name = trimmed.slice(0, 64);
    this.enqueuePersist();
    return { ...found };
  }

  touchMachineConnected(id: string): void {
    const found = this.state.machines.find((machine) => machine.id === id);
    if (!found) return;
    found.lastConnectedAt = new Date().toISOString();
    this.enqueuePersist();
  }

  removeMachine(id: string): boolean {
    const before = this.state.machines.length;
    this.state.machines = this.state.machines.filter((machine) => machine.id !== id);
    if (this.state.machines.length === before) return false;
    this.enqueuePersist();
    return true;
  }

  listPairedDevices(): StoredPairedDevice[] {
    return this.state.pairedDevices.map((device) => ({ ...device }));
  }

  findPairedDeviceByKey(publicKey: Uint8Array): StoredPairedDevice | undefined {
    const encoded = base64urlEncode(publicKey);
    const found = this.state.pairedDevices.find((device) => device.publicKey === encoded);
    return found ? { ...found } : undefined;
  }

  addOrUpdatePairedDevice(publicKey: Uint8Array, name: string): StoredPairedDevice {
    const encoded = base64urlEncode(publicKey);
    const now = new Date().toISOString();
    const existing = this.state.pairedDevices.find((device) => device.publicKey === encoded);
    if (existing) {
      if (name.trim()) existing.name = name.trim().slice(0, 64);
      existing.lastSeenAt = now;
      this.enqueuePersist();
      return { ...existing };
    }
    const created: StoredPairedDevice = {
      id: `dev-${crypto.randomUUID().slice(0, 8)}`,
      name: name.trim().slice(0, 64) || "Paired device",
      publicKey: encoded,
      pairedAt: now,
      lastSeenAt: now,
    };
    this.state.pairedDevices = [created, ...this.state.pairedDevices];
    this.enqueuePersist();
    return { ...created };
  }

  touchPairedDevice(publicKey: Uint8Array): void {
    const encoded = base64urlEncode(publicKey);
    const existing = this.state.pairedDevices.find((device) => device.publicKey === encoded);
    if (!existing) return;
    existing.lastSeenAt = new Date().toISOString();
    this.enqueuePersist();
  }

  revokePairedDevice(deviceId: string): boolean {
    const before = this.state.pairedDevices.length;
    this.state.pairedDevices = this.state.pairedDevices.filter((device) => device.id !== deviceId);
    if (this.state.pairedDevices.length === before) return false;
    this.enqueuePersist();
    return true;
  }

  fingerprintForEncodedKey(encodedPub: string): string {
    return fingerprintOf(base64urlDecode(encodedPub));
  }

  private enqueuePersist(): void {
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`;
    this.persistChain = this.persistChain
      .then(async () => {
        try {
          await nativeStoreWrite(MESH_STORE_FILE, snapshot);
          this.writeError = undefined;
        } catch (error) {
          this.writeError = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
      })
      .catch((error) => {
        this.log(`store write failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
}

function sanitizeMeshName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^[^a-z0-9]+/gu, "")
    .slice(0, 32);
  return cleaned || "themis-host";
}

export class NativeMeshLedger {
  private records: Signed[];
  private persistChain: Promise<void> = Promise.resolve();
  private writeError: Error | undefined;
  private readonly store: NativeMeshStore;
  private readonly log: (message: string) => void;

  private constructor(
    store: NativeMeshStore,
    records: Signed[],
    log: (message: string) => void,
  ) {
    this.store = store;
    this.records = records;
    this.log = log;
  }

  static async open(
    store: NativeMeshStore,
    log?: (message: string) => void,
  ): Promise<NativeMeshLedger> {
    const logger = log ?? ((message: string) => console.log(`themis-mesh: ${message}`));
    const raw = await nativeStoreRead(MESH_LEDGER_FILE);
    if (raw === null) {
      return new NativeMeshLedger(store, [], logger);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("doriterm-mesh-ledger.json is not valid JSON; refusing to overwrite it");
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.records) ||
      !parsed.records.every(isSignedRecord)
    ) {
      throw new Error("doriterm-mesh-ledger.json has an invalid schema; refusing to overwrite it");
    }
    return new NativeMeshLedger(
      store,
      parsed.records.map((record) => ({ ...record })),
      logger,
    );
  }

  get allRecords(): readonly Signed[] {
    return this.records;
  }

  async flush(): Promise<void> {
    await this.persistChain;
    if (this.writeError) throw this.writeError;
  }

  foundMesh(meshName?: string): MeshLedgerSummary {
    if (this.records.length > 0) return this.summary();
    const id = this.store.hostIdentity;
    const signPub = base64urlEncode(id.sign.publicKey);
    const noisePub = base64urlEncode(id.noise.publicKey);
    const nonce = new Uint8Array(16);
    crypto.getRandomValues(nonce);
    const cardBody: CardBody = {
      v: 2,
      kind: "machine",
      mesh: "-",
      inviter: "-",
      nonce: base64urlEncode(nonce),
      hostId: id.hostId,
      signPub,
      noisePub,
      name: sanitizeMeshName(meshName?.trim() || this.store.deviceName),
      hcId: id.hostId,
    };
    const card = signCard(cardBody, id.sign.secretKey);
    const foundBody: RecordBody = {
      v: 2,
      type: "found",
      mesh: "-",
      by: signPub,
      n: 1,
      prev: [],
      at: new Date().toISOString(),
      subject: { card },
    };
    const found = signRecord(foundBody, id.sign.secretKey);
    this.records = [found];
    this.enqueuePersist();
    return this.summary();
  }

  mergeRecords(incoming: readonly Signed[]): { added: number; summary: MeshLedgerSummary } {
    const before = this.records.length;
    this.appendVerified(incoming);
    return { added: this.records.length - before, summary: this.summary() };
  }

  revokeMember(signPub: string, reason: RevokeReason = "revoke"): MeshLedgerSummary {
    if (this.records.length === 0) throw new Error("Mesh has not been founded yet");
    const view = viewOf(this.records);
    if (!view.members.has(signPub)) {
      throw new Error("Member is not currently active in the mesh");
    }
    const targets = new Set<string>([signPub]);
    if (reason === "compromised") {
      let changed = true;
      while (changed) {
        changed = false;
        for (const member of view.members) {
          if (targets.has(member)) continue;
          const admitter = view.admitter.get(member);
          if (admitter && targets.has(admitter)) {
            targets.add(member);
            changed = true;
          }
        }
      }
    }
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const body: RecordBody = {
      v: 2,
      type: "revoke",
      mesh: this.meshId() ?? "-",
      by: mySignPub,
      n: this.nextCounter(mySignPub),
      prev: this.heads(),
      at: new Date().toISOString(),
      subject: { signPubs: [...targets], reason },
    };
    const record = signRecord(body, id.sign.secretKey);
    this.appendVerified([record]);
    return this.summary();
  }

  renameMember(signPub: string, newName: string): MeshLedgerSummary {
    if (this.records.length === 0) throw new Error("Mesh has not been founded yet");
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const body: RecordBody = {
      v: 2,
      type: "name",
      mesh: this.meshId() ?? "-",
      by: mySignPub,
      n: this.nextCounter(mySignPub),
      prev: this.heads(),
      at: new Date().toISOString(),
      subject: { signPub, name: sanitizeMeshName(newName) },
    };
    const record = signRecord(body, id.sign.secretKey);
    this.appendVerified([record]);
    return this.summary();
  }

  leaveMesh(): MeshLedgerSummary {
    this.records = [];
    this.enqueuePersist();
    return this.summary();
  }

  summary(): MeshLedgerSummary {
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const mid = this.meshId();
    if (!mid || this.records.length === 0) {
      return { founded: false, recordCount: 0, members: [], revoked: [] };
    }
    const view = viewOf(this.records);
    const members: MeshLedgerMember[] = [...view.members].map((signPub) => {
      const noisePub = view.noise.get(signPub);
      const fp = noisePub ? fingerprintOf(base64urlDecode(noisePub)) : "";
      const admitter = view.admitter.get(signPub);
      return {
        signPub,
        hostId: hostIdOf(base64urlDecode(signPub)),
        name: view.name.get(signPub) ?? signPub.slice(0, 8),
        fingerprint: fp,
        ...(admitter ? { admitter } : {}),
        isSelf: signPub === mySignPub,
      };
    });
    return {
      founded: true,
      meshId: mid,
      recordCount: this.records.length,
      members,
      revoked: [...view.revoked],
    };
  }

  private meshId(): string | undefined {
    for (const record of this.records) {
      const parsed = parseRecord(record);
      if (parsed?.type === "found") return meshIdOf(record);
    }
    return undefined;
  }

  private nextCounter(signPub: string): number {
    let max = 0;
    for (const record of this.records) {
      const parsed = parseRecord(record);
      if (parsed && parsed.by === signPub && parsed.n > max) max = parsed.n;
    }
    return max + 1;
  }

  private heads(): string[] {
    const referenced = new Set<string>();
    const allHashes: string[] = [];
    for (const record of this.records) {
      allHashes.push(hashOf(record));
      const parsed = parseRecord(record);
      if (parsed) {
        for (const previous of parsed.prev) referenced.add(previous);
      }
    }
    return allHashes.filter((entry) => !referenced.has(entry));
  }

  private appendVerified(incoming: readonly Signed[]): void {
    const known = new Set(this.records.map((record) => hashOf(record)));
    const fresh = incoming.filter((record) => !known.has(hashOf(record)));
    if (fresh.length === 0) return;
    if (this.records.length === 0) {
      this.records = [...fresh];
      this.enqueuePersist();
      return;
    }
    const merged = mergeAtDoor(this.records, [], fresh);
    if (merged.added.length > 0) {
      this.records = [...merged.stored];
      this.enqueuePersist();
    }
  }

  private enqueuePersist(): void {
    const snapshot = `${JSON.stringify({ version: 1, records: this.records }, null, 2)}\n`;
    this.persistChain = this.persistChain
      .then(async () => {
        try {
          await nativeStoreWrite(MESH_LEDGER_FILE, snapshot);
          this.writeError = undefined;
        } catch (error) {
          this.writeError = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
      })
      .catch((error) => {
        this.log(`ledger write failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
}
