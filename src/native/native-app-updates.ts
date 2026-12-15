import { invoke } from "@tauri-apps/api/core";
import type {
  AppUpdateStatus,
  AppUpdateUnknownReason,
  AvailableAppUpdate,
} from "../../shared/app-update";
import { compareGjcVersions } from "../../shared/gjc-version";

export const APP_UPDATE_STATE_FILE = "app-update-state.json";
export const FIRST_CHECK_DELAY_MS = 15_000;
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;

export interface AnnouncedVersionStore {
  get(): Promise<string | undefined>;
  set(version: string): Promise<void>;
}

export interface NativeAppUpdateMonitorOptions {
  currentVersion: string;
  fetchStatus: () => Promise<AppUpdateStatus>;
  announced: AnnouncedVersionStore;
  notify: (update: AvailableAppUpdate) => Promise<unknown>;
  onError: (message: string, error: unknown) => void;
}

export interface FetchStatusOptions {
  currentVersion: string;
  invokeNative?: typeof invoke;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export function createAnnouncedVersionStore(
  readStore: (name: string) => Promise<string | null>,
  writeStore: (name: string, content: string) => Promise<void>,
): AnnouncedVersionStore {
  return {
    async get() {
      const raw = await readStore(APP_UPDATE_STATE_FILE);
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as { announcedAppVersion?: unknown };
        return typeof parsed.announcedAppVersion === "string" && parsed.announcedAppVersion
          ? parsed.announcedAppVersion
          : undefined;
      } catch {
        return undefined;
      }
    },
    async set(version) {
      await writeStore(APP_UPDATE_STATE_FILE, JSON.stringify({ announcedAppVersion: version }));
    },
  };
}

export function appUpdateFetcher(options: FetchStatusOptions): () => Promise<AppUpdateStatus> {
  const invokeNative = options.invokeNative ?? invoke;
  const now = options.now ?? Date.now;
  const unknown = (reason: AppUpdateUnknownReason): AppUpdateStatus => ({
    state: "unknown",
    currentVersion: options.currentVersion,
    reason,
    checkedAtMs: now(),
  });
  return async () => {
    let raw: unknown;
    try {
      raw = await invokeNative<unknown>("native_app_update_check");
    } catch (error) {
      options.onError?.(error);
      return unknown("unreachable");
    }
    const status = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    if (
      (status.state === "current" || status.state === "available" || status.state === "unknown") &&
      typeof status.currentVersion === "string"
    )
      return raw as AppUpdateStatus;
    options.onError?.(new Error("Unexpected app update response"));
    return unknown("invalid-response");
  };
}

export class NativeAppUpdateMonitor {
  private latest: AppUpdateStatus;
  private inFlight: Promise<AppUpdateStatus> | undefined;
  private timers: { timeout?: ReturnType<typeof setTimeout>; interval?: ReturnType<typeof setInterval> } = {};
  private readonly options: NativeAppUpdateMonitorOptions;

  constructor(options: NativeAppUpdateMonitorOptions) {
    this.options = options;
    this.latest = { state: "unchecked", currentVersion: options.currentVersion };
  }

  status(): AppUpdateStatus {
    return this.latest;
  }

  check(options: { notify: boolean }): Promise<AppUpdateStatus> {
    this.inFlight ??= this.run(options.notify).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  startAutomaticChecks(
    enabled: () => boolean | Promise<boolean>,
    schedule: { firstDelayMs: number; intervalMs: number } = {
      firstDelayMs: FIRST_CHECK_DELAY_MS,
      intervalMs: CHECK_INTERVAL_MS,
    },
  ): void {
    this.dispose();
    const tick = () => {
      void Promise.resolve()
        .then(enabled)
        .then((on) => (on ? this.check({ notify: true }) : undefined))
        .catch((error: unknown) => this.options.onError("App update check failed", error));
    };
    this.timers = {
      timeout: setTimeout(tick, schedule.firstDelayMs),
      interval: setInterval(tick, schedule.intervalMs),
    };
  }

  dispose(): void {
    if (this.timers.timeout !== undefined) clearTimeout(this.timers.timeout);
    if (this.timers.interval !== undefined) clearInterval(this.timers.interval);
    this.timers = {};
  }

  private async run(notify: boolean): Promise<AppUpdateStatus> {
    const status = await this.options.fetchStatus();
    this.latest = status;
    if (status.state !== "available") return status;
    let announced: string | undefined;
    try {
      announced = await this.options.announced.get();
    } catch (error) {
      this.options.onError("App update: could not read the announced version", error);
    }
    if (announced && compareGjcVersions(status.latestVersion, announced) <= 0) return status;
    try {
      await this.options.announced.set(status.latestVersion);
    } catch (error) {
      this.options.onError("App update: could not record the announced version", error);
    }
    if (notify) {
      try {
        await this.options.notify(status);
      } catch (error) {
        this.options.onError("App update notification failed", error);
      }
    }
    return status;
  }
}

export function installableStatus(status: AppUpdateStatus, packaged: boolean): AppUpdateStatus {
  if (packaged || status.state !== "available" || !status.asset) return status;
  const { asset: _asset, ...rest } = status;
  return rest;
}
