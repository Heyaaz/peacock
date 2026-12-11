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

/**
 * Owns the lifetime of the remote access server: settings, the device registry,
 * Tailscale Serve, and the event fan-out.
 *
 * The desktop app calls into this from its own process; nothing here imports
 * Electron, so the whole host side can run and be tested under plain Node.
 */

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
  /** The clock a Tailscale summary's age is read on; tests pass their own. */
  now?: () => number;
  /** The project root a local workspace belongs to, for a phone's new sessions (design M5). */
  projectRoot?: (workspace: string) => Promise<string>;
  /** The desktop's conversation search, for a phone's search (design M6). */
  search?: () => RemoteSearchSource | undefined;
  /** Web Push subscriptions and delivery (#305); tests pass one with a fake transport. */
  push?: RemotePush;
  /** Another computer's terminals, once the mesh exists (mobile design M3/M4); read per request. */
  terminals?: () => RemoteTerminalRelay | undefined;
}

const UNKNOWN_TAILSCALE: TailscaleSummary = {
  installed: false,
  connected: false,
  serveEnabled: false,
};

/** How long a read owner login stays good enough to admit a request. */
const IDENTITY_TTL_MS = 30_000;

/**
 * How long a read Tailscale summary answers a plain reread. Each read spawns three `tailscale` processes and the open
 * 기기 연결 page rereads every few seconds; what changes the answer from here (switching access, moving the port) and
 * 상태 다시 확인 read afresh instead.
 */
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
  /**
   * Each session's last published configuration, kept here rather than in a listener: a session's
   * configuration is published once when it opens, and access switched on (or moved to another port)
   * after that must still let a phone change its model or effort (design M5).
   */
  private readonly sessionConfigs = new RemoteSessionConfigs();
  /** The port whose Serve mapping this app created and still owns. */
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
    // A phone's push subscription lives exactly as long as its pairing (#305).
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

  /** Applies persisted settings. Called once the app is ready. */
  start(): Promise<void> {
    this.starting ??= this.apply().catch((error: unknown) => {
      this.lastError = describe(error);
      this.log(`remote access failed to start: ${this.lastError}`);
    });
    return this.starting;
  }

  /** The host's state; `fresh` asks Tailscale again instead of answering from a recent read. */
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

  /** 상태 다시 확인: the state with Tailscale asked again. */
  refresh(): Promise<RemoteAccessState> {
    return this.state({ fresh: true });
  }

  /**
   * The Tailscale summary for `port`: unless `fresh` is asked for, the last one read while it is recent, else the
   * read already under way; otherwise a new read. A read that lands after a newer one does not replace it.
   */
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

  /** Terminal access for one device: the device store refuses it for a view-only device. */
  async setDeviceTerminal(deviceId: string, enabled: boolean): Promise<RemoteAccessState> {
    this.devices.setTerminal(deviceId, enabled);
    this.log(`remote device terminal access ${enabled ? "granted" : "removed"}: ${deviceId}`);
    return this.state();
  }

  /** Whether phones with terminal access may open this other computer's shells; kept with the other settings. */
  async setTerminalMachine(machineId: string, allowed: boolean): Promise<RemoteAccessState> {
    if (!isTerminalMachineId(machineId)) throw new Error("Machine ID is invalid");
    const previous = this.settings.get();
    const others = previous.terminalMachines.filter((id) => id !== machineId);
    this.settings.save({ ...previous, terminalMachines: allowed ? [...others, machineId] : others });
    this.log(`remote terminals ${allowed ? "allowed" : "refused"} for machine ${machineId}`);
    this.server?.notifyTerminalsChanged();
    return this.state();
  }

  /** The stored terminal sessions changed (a phone with access rereads its list). */
  notifyTerminalsChanged(): void {
    this.server?.notifyTerminalsChanged();
  }

  publish(event: AgentEvent): void {
    this.sessionConfigs.remember(event);
    this.server?.publish(event);
  }

  /**
   * Wakes the paired phones for a session activity the desktop announces (#305).
   *
   * Nothing is sent while remote access is off: the phone could not open the
   * session anyway, and the user has closed the remote surface. A session hidden
   * from remote devices is not even named to them.
   */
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

  /**
   * Serializes settings transitions.
   *
   * Starting a listener and disabling remote access are both asynchronous, and
   * running them side by side let a slow start assign its server after the stop
   * had already found nothing to stop. Each apply reads the settings when it runs,
   * so a queued disable always sees the latest desired state.
   */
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
    // A previous cleanup may have been skipped because the setting changed again
    // while its enable was in flight. Retry it against the port actually owned
    // before setting up the new port.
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

  /**
   * The owner login Serve stamps on a request from one of the owner's devices.
   *
   * Re-read at most every 30s: `tailscale status` spawns a process, and a phone
   * reconnecting must not pay for one per request. An answer that cannot be read
   * closes identity access rather than leaving the last one open.
   */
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
      // The user may have disabled remote access (or moved the port) while the
      // listener was starting. Publishing it then would leave the listener alive
      // under a disabled setting, so a stale start stops itself.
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
        // Only a confirmed removal releases ownership. If cleanup fails, the
        // mapping still exists and the next transition has to retry this exact port.
        await this.disableManagedServe(port);
        return;
      }
      this.log(`tailscale serve mapped https://${summary.dnsName ?? "this machine"}/ to 127.0.0.1:${port}`);
      this.lastTailscale = await this.tailscale.summary(port).catch(() => summary);
    } else {
      this.lastError = result.stderr.trim() || "Tailscale Serve 설정에 실패했습니다.";
    }
  }

  /** Removes the Serve mapping this app created, preserving ownership on failure. */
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
