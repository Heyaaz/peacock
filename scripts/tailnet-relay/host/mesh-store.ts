import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import {
  base64urlDecode,
  base64urlEncode,
  fingerprintOf,
  generateHostIdentity,
  generateX25519,
  hostIdentityFromSecrets,
  x25519FromSecret,
  type HostIdentity,
  type KeyPair,
} from "../../../core/doriterm/crypto/index.js";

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

const LEGACY_DEFAULT_RELAY_URL = "https://relay-doriface.omo.dev";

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

function isLegacyDefault(relayUrl: string): boolean {
  return relayUrl.replace(/\/+$/u, "").toLowerCase() === LEGACY_DEFAULT_RELAY_URL;
}

export class MeshStore {
  private readonly filePath: string;
  private state: PersistedMeshState;

  constructor(userDataDirectory: string) {
    this.filePath = path.join(userDataDirectory, "doriterm-mesh.json");
    this.state = this.loadOrInit();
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
    this.persist();
    return { ...this.state.hostUplink };
  }

  get legacyRelaySwitchedOff(): boolean {
    return this.state.legacyRelaySwitchedOff === true;
  }

  dismissLegacyRelayNotice(): void {
    if (this.state.legacyRelaySwitchedOff !== true) return;
    delete this.state.legacyRelaySwitchedOff;
    this.persist();
  }

  listMachines(): StoredRemoteMachine[] {
    return this.state.machines.map((m) => ({ ...m }));
  }

  getMachine(id: string): StoredRemoteMachine | undefined {
    const found = this.state.machines.find((m) => m.id === id);
    return found ? { ...found } : undefined;
  }

  getMachineByHostId(hostId: string): StoredRemoteMachine | undefined {
    const found = this.state.machines.find((m) => m.hostId === hostId);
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
    const existing = this.state.machines.find((m) => m.hostId === input.hostId);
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
      this.persist();
      return { ...existing };
    }
    const created: StoredRemoteMachine = {
      id: `machine-${randomUUID().slice(0, 8)}`,
      hostId: input.hostId,
      name: input.name.trim() || input.hostId.slice(0, 8),
      noiseStaticPub: encodedNoise,
      ...(encodedSign ? { signPub: encodedSign } : {}),
      relayUrl: input.relayUrl,
      addedAt: now,
      lastConnectedAt: now,
    };
    this.state.machines = [created, ...this.state.machines];
    this.persist();
    return { ...created };
  }

  renameMachine(id: string, name: string): StoredRemoteMachine {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Machine name cannot be empty");
    const found = this.state.machines.find((m) => m.id === id);
    if (!found) throw new Error("Remote machine not found");
    found.name = trimmed.slice(0, 64);
    this.persist();
    return { ...found };
  }

  touchMachineConnected(id: string): void {
    const found = this.state.machines.find((m) => m.id === id);
    if (!found) return;
    found.lastConnectedAt = new Date().toISOString();
    this.persist();
  }

  removeMachine(id: string): boolean {
    const before = this.state.machines.length;
    this.state.machines = this.state.machines.filter((m) => m.id !== id);
    if (this.state.machines.length === before) return false;
    this.persist();
    return true;
  }

  listPairedDevices(): StoredPairedDevice[] {
    return this.state.pairedDevices.map((d) => ({ ...d }));
  }

  findPairedDeviceByKey(publicKey: Uint8Array): StoredPairedDevice | undefined {
    const encoded = base64urlEncode(publicKey);
    const found = this.state.pairedDevices.find((d) => d.publicKey === encoded);
    return found ? { ...found } : undefined;
  }

  addOrUpdatePairedDevice(publicKey: Uint8Array, name: string): StoredPairedDevice {
    const encoded = base64urlEncode(publicKey);
    const now = new Date().toISOString();
    const existing = this.state.pairedDevices.find((d) => d.publicKey === encoded);
    if (existing) {
      if (name.trim()) existing.name = name.trim().slice(0, 64);
      existing.lastSeenAt = now;
      this.persist();
      return { ...existing };
    }
    const created: StoredPairedDevice = {
      id: `dev-${randomUUID().slice(0, 8)}`,
      name: name.trim().slice(0, 64) || "Paired device",
      publicKey: encoded,
      pairedAt: now,
      lastSeenAt: now,
    };
    this.state.pairedDevices = [created, ...this.state.pairedDevices];
    this.persist();
    return { ...created };
  }

  touchPairedDevice(publicKey: Uint8Array): void {
    const encoded = base64urlEncode(publicKey);
    const existing = this.state.pairedDevices.find((d) => d.publicKey === encoded);
    if (!existing) return;
    existing.lastSeenAt = new Date().toISOString();
    this.persist();
  }

  revokePairedDevice(deviceId: string): boolean {
    const before = this.state.pairedDevices.length;
    this.state.pairedDevices = this.state.pairedDevices.filter((d) => d.id !== deviceId);
    if (this.state.pairedDevices.length === before) return false;
    this.persist();
    return true;
  }

  fingerprintForEncodedKey(encodedPub: string): string {
    return fingerprintOf(base64urlDecode(encodedPub));
  }

  private loadOrInit(): PersistedMeshState {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedMeshState>;
      if (
        raw &&
        raw.version === 1 &&
        typeof raw.deviceSecretKey === "string" &&
        typeof raw.hostSignSecret === "string" &&
        typeof raw.hostNoiseSecret === "string"
      ) {
        const loaded: PersistedMeshState = {
          version: 1,
          deviceName: typeof raw.deviceName === "string" && raw.deviceName.trim() ? raw.deviceName : defaultDeviceName(),
          deviceSecretKey: raw.deviceSecretKey,
          hostSignSecret: raw.hostSignSecret,
          hostNoiseSecret: raw.hostNoiseSecret,
          hostUplink: {
            enabled: raw.hostUplink?.enabled === true,
            relayUrl: typeof raw.hostUplink?.relayUrl === "string" ? raw.hostUplink.relayUrl.trim() : "",
          },
          legacyDefaultRelayCleared: true,
          ...(raw.legacyRelaySwitchedOff === true ? { legacyRelaySwitchedOff: true as const } : {}),
          machines: Array.isArray(raw.machines) ? raw.machines : [],
          pairedDevices: Array.isArray(raw.pairedDevices) ? raw.pairedDevices : [],
        };
        if (raw.legacyDefaultRelayCleared !== true) {
          if (isLegacyDefault(loaded.hostUplink.relayUrl)) {
            if (loaded.hostUplink.enabled) loaded.legacyRelaySwitchedOff = true;
            loaded.hostUplink = { enabled: false, relayUrl: "" };
          }
          this.state = loaded;
          try {
            this.persist();
          } catch {
          }
        }
        return loaded;
      }
    } catch {
    }
    const device = generateX25519();
    const host = generateHostIdentity();
    const initial: PersistedMeshState = {
      version: 1,
      deviceName: defaultDeviceName(),
      deviceSecretKey: base64urlEncode(device.secretKey),
      hostSignSecret: base64urlEncode(host.sign.secretKey),
      hostNoiseSecret: base64urlEncode(host.noise.secretKey),
      hostUplink: {
        enabled: false,
        relayUrl: "",
      },
      legacyDefaultRelayCleared: true,
      machines: [],
      pairedDevices: [],
    };
    this.state = initial;
    this.persist();
    return initial;
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}

function defaultDeviceName(): string {
  const host = hostname().replace(/\.local$/u, "").trim();
  return host ? `Peacock (${host})` : "Peacock";
}
