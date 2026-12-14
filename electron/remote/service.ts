import { existsSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "../../shared/agent-contract.js";
import {
  parseRemotePort,
  type RemoteAccessState,
  type RemotePermission,
  type TailscaleSummary,
} from "../../shared/remote-protocol.js";
import { DeviceStore } from "./devices.js";
import { OperationReceiptFile } from "./operation-receipts.js";
import { RemotePush } from "./push.js";
import { remotePushKind } from "../../shared/remote-push.js";
import type { RemoteOperationsHost } from "./operations.js";
import type { RemoteSearchSource } from "./remote-search.js";
import { RemoteServer } from "./server.js";
import { RemoteSessionConfigs } from "./session-control.js";
import { RemoteSettingsStore, isTerminalMachineId } from "./settings.js";
import { TailscaleClient } from "./tailscale.js";
import type { RemoteTerminalRelay } from "./terminal-relay.js";


export interface RemoteAccessServiceOptions {
  userDataDirectory: string;
  webRoot: string;
  version: string;
  workspace: () => string;
  host: RemoteOperationsHost;
  settings?: RemoteSettingsStore;
  devices?: DeviceStore;
  tailscale?: TailscaleClient;
  log?: (message: string) => void;
  now?: () => number;
  projectRoot?: (workspace: string) => Promise<string>;
  search?: () => RemoteSearchSource | undefined;
  push?: RemotePush;
  terminals?: () => RemoteTerminalRelay | undefined;
}

const UNKNOWN_TAILSCALE: TailscaleSummary = {
  installed: false,
  connected: false,
  serveEnabled: false,
};

const IDENTITY_TTL_MS = 30_000;

const TAILSCALE_TTL_MS = 30_000;

export class RemoteAccessService {
  private applying: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly settings: RemoteSettingsStore;
  private readonly devices: DeviceStore;
  private readonly tailscale: TailscaleClient;
  private readonly log: (message: string) => void;
  private readonly webRoot: string;
  private readonly push: RemotePush;
  private server?: RemoteServer;
  private readonly sessionConfigs = new RemoteSessionConfigs();
  private serveManagedPort?: number;
  private lastError = "";
  private lastTailscale = UNKNOWN_TAILSCALE;
  private identityCache?: { at: number; login?: string };
  private starting?: Promise<void>;
  private readonly now: () => number;
  private tailscaleSeq = 0;
  private tailscaleCache?: { at: number; port: number; seq: number; summary: TailscaleSummary };
  private tailscaleRead?: { port: number; seq: number; promise: Promise<TailscaleSummary> };

  constructor(private readonly options: RemoteAccessServiceOptions) {
    this.settings = options.settings ?? new RemoteSettingsStore(options.userDataDirectory);
    this.devices =
      options.devices ?? new DeviceStore(path.join(options.userDataDirectory, "remote-devices.json"));
    this.tailscale = options.tailscale ?? new TailscaleClient();
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.webRoot = options.webRoot;
    this.devices.subscribe((change) => {
      if (change.type === "revoked") this.server?.closeDeviceStreams(change.deviceId);
      if (change.type === "revoked" || change.type === "removed")
        this.log(`remote device access removed: ${change.deviceId}`);
    });
    this.push =
      options.push ??
      new RemotePush({ filePath: path.join(options.userDataDirectory, "remote-push.json"), log: this.log });
    this.push.retainDevices((deviceId) => this.devices.get(deviceId) !== undefined);
    this.devices.subscribe((change) => {
      if (change.type === "revoked" || change.type === "removed") this.push.removeDevice(change.deviceId);
    });
  }

  get deviceStore(): DeviceStore {
    return this.devices;
  }

  start(): Promise<void> {
    this.starting ??= this.apply().catch((error: unknown) => {
      this.lastError = describe(error);
      this.log(`remote access failed to start: ${this.lastError}`);
    });
    return this.starting;
  }

  async state(options: { fresh?: boolean } = {}): Promise<RemoteAccessState> {
    await this.start();
    this.lastTailscale = await this.readTailscale(this.settings.get().port, options.fresh === true).catch(() => ({
      ...UNKNOWN_TAILSCALE,
      detail: "Tailscale 상태를 확인하지 못했습니다.",
    }));
    const settings = this.settings.get();
    const missingClient =
      settings.enabled && !existsSync(path.join(this.webRoot, "index.web.html"))
        ? "원격 웹 클라이언트가 아직 빌드되지 않았습니다 (npm run build:web)."
        : "";
    const error = missingClient || this.lastError;
    const baseUrl = this.baseUrl();
    return {
      enabled: settings.enabled,
      running: this.server?.running ?? false,
      port: this.server?.address.port ?? settings.port,
      ...(baseUrl ? { baseUrl } : {}),
      tailscale: this.lastTailscale,
      devices: this.devices.list(),
      pairing: this.devices.currentPairing(),
      terminalMachines: settings.terminalMachines,
      ...(error ? { error } : {}),
    };
  }

  refresh(): Promise<RemoteAccessState> {
    return this.state({ fresh: true });
  }

  private readTailscale(port: number, fresh: boolean): Promise<TailscaleSummary> {
    const now = this.now();
    const cached = this.tailscaleCache;
    if (!fresh && cached?.port === port && now - cached.at < TAILSCALE_TTL_MS) return Promise.resolve(cached.summary);
    const running = this.tailscaleRead;
    if (!fresh && running?.port === port) return running.promise;
    const seq = ++this.tailscaleSeq;
    const promise = this.tailscale
      .summary(port)
      .then((summary) => {
        if (!this.tailscaleCache || this.tailscaleCache.seq < seq)
          this.tailscaleCache = { at: now, port, seq, summary };
        const latest = this.tailscaleCache;
        return latest.port === port && latest.seq > seq ? latest.summary : summary;
      })
      .finally(() => {
        if (this.tailscaleRead?.seq === seq) this.tailscaleRead = undefined;
      });
    this.tailscaleRead = { port, seq, promise };
    return promise;
  }

  private baseUrl(): string | undefined {
    if (this.lastTailscale.serveOrigin && this.lastTailscale.serveEnabled)
      return `${this.lastTailscale.serveOrigin}/`;
    if (this.lastTailscale.dnsName) return `https://${this.lastTailscale.dnsName}/`;
    return undefined;
  }

  async setEnabled(enabled: boolean): Promise<RemoteAccessState> {
    const previous = this.settings.get();
    if (previous.enabled === enabled) return this.state({ fresh: true });
    this.settings.save({ ...previous, enabled });
    await this.apply();
    return this.state({ fresh: true });
  }

  async setPort(port: number): Promise<RemoteAccessState> {
    const parsed = parseRemotePort(port);
    if (parsed === undefined) throw new Error("Port must be between 1024 and 65535");
    const previous = this.settings.get();
    if (previous.port === parsed) return this.state({ fresh: true });
    this.settings.save({ ...previous, port: parsed });
    await this.apply();
    return this.state({ fresh: true });
  }

  async issuePairingCode(permission: RemotePermission): Promise<RemoteAccessState> {
    const settings = this.settings.get();
    if (!settings.enabled) throw new Error("Turn remote access on first");
    this.devices.issuePairingCode(permission);
    return this.state();
  }

  async clearPairingCode(): Promise<RemoteAccessState> {
    this.devices.clearPairingCode();
    return this.state();
  }

  async setDevicePermission(
    deviceId: string,
    permission: RemotePermission,
  ): Promise<RemoteAccessState> {
    this.devices.setPermission(deviceId, permission);
    return this.state();
  }

  async revokeDevice(deviceId: string): Promise<RemoteAccessState> {
    this.devices.revoke(deviceId);
    return this.state();
  }

  async forgetDevice(deviceId: string): Promise<RemoteAccessState> {
    this.devices.remove(deviceId);
    return this.state();
  }

  async setDeviceTerminal(deviceId: string, enabled: boolean): Promise<RemoteAccessState> {
    this.devices.setTerminal(deviceId, enabled);
    this.log(`remote device terminal access ${enabled ? "granted" : "removed"}: ${deviceId}`);
    return this.state();
  }

  async setTerminalMachine(machineId: string, allowed: boolean): Promise<RemoteAccessState> {
    if (!isTerminalMachineId(machineId)) throw new Error("Machine ID is invalid");
    const previous = this.settings.get();
    const others = previous.terminalMachines.filter((id) => id !== machineId);
    this.settings.save({ ...previous, terminalMachines: allowed ? [...others, machineId] : others });
    this.log(`remote terminals ${allowed ? "allowed" : "refused"} for machine ${machineId}`);
    this.server?.notifyTerminalsChanged();
    return this.state();
  }

  notifyTerminalsChanged(): void {
    this.server?.notifyTerminalsChanged();
  }

  publish(event: AgentEvent): void {
    this.sessionConfigs.remember(event);
    this.server?.publish(event);
  }

  notifyActivity(sessionId: string, category: string): void {
    const kind = remotePushKind(category);
    if (!kind || !this.settings.get().enabled) return;
    if (this.options.host.hiddenFromRemote?.(sessionId)) return;
    void this.push.send({ kind, sessionId }).catch((error: unknown) => {
      this.log(`remote push failed: ${describe(error)}`);
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.applying.catch(() => undefined);
    await this.server?.stop();
    this.server = undefined;
  }

  private apply(): Promise<void> {
    const run = (): Promise<void> => this.applyNow();
    const next = this.applying.then(run, run);
    this.applying = next.catch(() => undefined);
    return next;
  }

  private async applyNow(): Promise<void> {
    const settings = this.settings.get();
    if (this.disposed || !settings.enabled) {
      await this.server?.stop();
      this.server = undefined;
      if (this.serveManagedPort !== undefined)
        await this.disableManagedServe(this.serveManagedPort);
      if (this.serveManagedPort === undefined) this.lastError = "";
      return;
    }
    let cleanupBlocked = false;
    let cleanupError = "";
    if (
      this.serveManagedPort !== undefined &&
      this.serveManagedPort !== settings.port
    ) {
      cleanupBlocked = !(await this.disableManagedServe(
        this.serveManagedPort,
      ));
      if (cleanupBlocked) cleanupError = this.lastError;
    }
    await this.ensureServer(settings.port);
    if (cleanupBlocked) this.lastError = cleanupError;
    if (!cleanupBlocked && !this.lastError) await this.ensureServe(settings.port);
  }

  private async ownerIdentity(): Promise<{ login: string } | undefined> {
    const now = Date.now();
    if (this.identityCache && now - this.identityCache.at < IDENTITY_TTL_MS) {
      return this.identityCache.login ? { login: this.identityCache.login } : undefined;
    }
    const identity = await this.tailscale.identity().catch(() => undefined);
    this.identityCache = { at: now, ...(identity ? { login: identity.login } : {}) };
    return identity;
  }

  private async ensureServer(port: number): Promise<void> {
    const desired = this.settings.get();
    if (this.disposed || !desired.enabled || desired.port !== port) return;
    if (this.server?.running && this.server.address.port === port) return;
    await this.server?.stop();
    const server = new RemoteServer({
      webRoot: this.webRoot,
      version: this.options.version,
      workspace: this.options.workspace(),
      devices: this.devices,
      host: this.options.host,
      port,
      allowedHosts: () => this.allowedHosts(),
      allowedOrigins: () => this.allowedOrigins(port),
      identity: () => this.ownerIdentity(),
      ...(this.options.projectRoot ? { projectRoot: this.options.projectRoot } : {}),
      ...(this.options.search ? { search: this.options.search } : {}),
      sessionConfigs: this.sessionConfigs,
      push: this.push,
      terminals: () => this.options.terminals?.(),
      terminalMachines: () => this.settings.get().terminalMachines,
      receipts: new OperationReceiptFile(
        path.join(
          this.options.userDataDirectory,
          "remote-operation-receipts.jsonl",
        ),
      ),
      log: this.log,
    });
    try {
      await server.start();
      const latest = this.settings.get();
      if (this.disposed || !latest.enabled || latest.port !== port) {
        await server.stop().catch(() => undefined);
        return;
      }
      this.server = server;
      this.lastError = "";
      this.log(`remote access server listening on 127.0.0.1:${server.address.port}`);
    } catch (error) {
      this.server = undefined;
      this.lastError = describe(error);
      this.log(`remote access server failed to start: ${this.lastError}`);
    }
  }

  private async ensureServe(port: number): Promise<void> {
    const summary = await this.tailscale.summary(port).catch(() => undefined);
    if (summary) this.lastTailscale = summary;
    if (!summary?.installed || !summary.connected) return;
    if (summary.serveEnabled) return;
    const beforeEnable = this.settings.get();
    if (this.disposed || !beforeEnable.enabled || beforeEnable.port !== port) return;
    const result = await this.tailscale.enableServe(port).catch(() => undefined);
    if (!result) return;
    if (result.code === 0) {
      this.serveManagedPort = port;
      const latest = this.settings.get();
      if (this.disposed || !latest.enabled || latest.port !== port) {
        await this.disableManagedServe(port);
        return;
      }
      this.log(`tailscale serve mapped https://${summary.dnsName ?? "this machine"}/ to 127.0.0.1:${port}`);
      this.lastTailscale = await this.tailscale.summary(port).catch(() => summary);
    } else {
      this.lastError = result.stderr.trim() || "Tailscale Serve 설정에 실패했습니다.";
    }
  }

  private async disableManagedServe(port: number): Promise<boolean> {
    const entries = await this.tailscale.serveEntries().catch(() => []);
    try {
      const result = await this.tailscale.disableServe(port, entries);
      if (result.code === 0) {
        if (this.serveManagedPort === port) this.serveManagedPort = undefined;
        this.lastError = "";
        this.log("tailscale serve mapping removed");
        return true;
      }
      this.lastError =
        result.stderr.trim() || "Tailscale Serve 매핑을 해제하지 못했습니다.";
      this.log(`tailscale serve was left in place: ${this.lastError}`);
    } catch (error) {
      this.lastError = describe(error);
      this.log(`tailscale serve cleanup failed: ${this.lastError}`);
    }
    return false;
  }

  private allowedHosts(): string[] {
    const hosts = ["127.0.0.1", "localhost", "::1"];
    if (this.lastTailscale.dnsName) hosts.push(this.lastTailscale.dnsName.toLowerCase());
    return hosts;
  }

  private allowedOrigins(port: number): string[] {
    const origins = [
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ];
    if (this.lastTailscale.dnsName) origins.push(`https://${this.lastTailscale.dnsName}`);
    return origins;
  }
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim() || "Unknown failure";
}
