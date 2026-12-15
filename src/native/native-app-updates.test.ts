import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUpdateStatus } from "../../shared/app-update";
import {
  appUpdateFetcher,
  createAnnouncedVersionStore,
  installableStatus,
  NativeAppUpdateMonitor,
  type AnnouncedVersionStore,
} from "./native-app-updates";

const available = (version: string): AppUpdateStatus => ({
  state: "available",
  currentVersion: "1.0.0",
  latestVersion: version,
  releaseUrl: `https://github.com/o/r/releases/tag/v${version}`,
  checkedAtMs: 1,
});

function memoryAnnounced(initial?: string): AnnouncedVersionStore & { value?: string } {
  const store: AnnouncedVersionStore & { value?: string } = {
    value: initial,
    get: async () => store.value,
    set: async (version) => {
      store.value = version;
    },
  };
  return store;
}

function monitor(overrides: {
  statuses: AppUpdateStatus[];
  announced?: AnnouncedVersionStore;
  notify?: (update: unknown) => Promise<void>;
  onError?: (message: string, error: unknown) => void;
}) {
  const queue = [...overrides.statuses];
  const notify = vi.fn(overrides.notify ?? (async () => undefined));
  const onError = vi.fn(overrides.onError ?? (() => undefined));
  const fetchStatus = vi.fn(async () => queue.shift() ?? queue[0]!);
  const instance = new NativeAppUpdateMonitor({
    currentVersion: "1.0.0",
    fetchStatus,
    announced: overrides.announced ?? memoryAnnounced(),
    notify,
    onError,
  });
  return { instance, notify, onError, fetchStatus };
}

describe("NativeAppUpdateMonitor", () => {
  it("starts unchecked and remembers the latest result", async () => {
    const { instance } = monitor({ statuses: [available("1.1.0")] });
    expect(instance.status()).toEqual({ state: "unchecked", currentVersion: "1.0.0" });
    const status = await instance.check({ notify: false });
    expect(instance.status()).toBe(status);
  });

  it("announces a new version once and records it", async () => {
    const announced = memoryAnnounced();
    const { instance, notify } = monitor({
      statuses: [available("1.1.0"), available("1.1.0"), available("1.2.0")],
      announced,
    });
    await instance.check({ notify: true });
    await instance.check({ notify: true });
    await instance.check({ notify: true });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([update]) => (update as { latestVersion: string }).latestVersion)).toEqual([
      "1.1.0",
      "1.2.0",
    ]);
    expect(announced.value).toBe("1.2.0");
  });

  it("records a manual check without notifying", async () => {
    const announced = memoryAnnounced();
    const { instance, notify } = monitor({ statuses: [available("1.1.0")], announced });
    await instance.check({ notify: false });
    expect(notify).not.toHaveBeenCalled();
    expect(announced.value).toBe("1.1.0");
  });

  it("shares one in-flight check", async () => {
    const { instance, fetchStatus } = monitor({ statuses: [available("1.1.0")] });
    const [first, second] = await Promise.all([
      instance.check({ notify: false }),
      instance.check({ notify: false }),
    ]);
    expect(first).toBe(second);
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("reports failures to record or notify instead of hiding them", async () => {
    const failing: AnnouncedVersionStore = {
      get: async () => undefined,
      set: async () => {
        throw new Error("disk full");
      },
    };
    const { instance, onError, notify } = monitor({
      statuses: [available("1.1.0")],
      announced: failing,
      notify: async () => {
        throw new Error("denied");
      },
    });
    const status = await instance.check({ notify: true });
    expect(status.state).toBe("available");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls.map(([message]) => message)).toEqual([
      "App update: could not record the announced version",
      "App update notification failed",
    ]);
  });

  describe("automatic checks", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("waits for the first delay, then repeats on the interval while enabled", async () => {
      const { instance, fetchStatus } = monitor({ statuses: [available("1.1.0")] });
      let enabled = true;
      instance.startAutomaticChecks(() => enabled, { firstDelayMs: 100, intervalMs: 1_000 });
      await vi.advanceTimersByTimeAsync(99);
      expect(fetchStatus).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      enabled = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      enabled = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
      instance.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchStatus).toHaveBeenCalledTimes(2);
    });

    it("reports a failing enabled check", async () => {
      const { instance, onError } = monitor({ statuses: [available("1.1.0")] });
      instance.startAutomaticChecks(
        async () => {
          throw new Error("settings unreadable");
        },
        { firstDelayMs: 10, intervalMs: 1_000 },
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(onError).toHaveBeenCalledWith("App update check failed", expect.any(Error));
      instance.dispose();
    });

    it("restarting replaces the previous schedule", async () => {
      const { instance, fetchStatus } = monitor({ statuses: [available("1.1.0")] });
      instance.startAutomaticChecks(() => true, { firstDelayMs: 10, intervalMs: 1_000 });
      instance.startAutomaticChecks(() => true, { firstDelayMs: 20, intervalMs: 1_000 });
      await vi.advanceTimersByTimeAsync(20);
      expect(fetchStatus).toHaveBeenCalledTimes(1);
      instance.dispose();
    });
  });
});

describe("appUpdateFetcher", () => {
  const invokeWith = (impl: () => Promise<unknown>) =>
    vi.fn(impl) as unknown as typeof import("@tauri-apps/api/core").invoke;

  it("passes a valid native status through", async () => {
    const status = available("1.1.0");
    const fetchStatus = appUpdateFetcher({
      currentVersion: "1.0.0",
      invokeNative: invokeWith(async () => status),
    });
    await expect(fetchStatus()).resolves.toEqual(status);
  });

  it("turns a failed command into an unreachable status and reports it", async () => {
    const onError = vi.fn();
    const fetchStatus = appUpdateFetcher({
      currentVersion: "1.0.0",
      invokeNative: invokeWith(async () => {
        throw new Error("offline");
      }),
      now: () => 5,
      onError,
    });
    await expect(fetchStatus()).resolves.toEqual({
      state: "unknown",
      currentVersion: "1.0.0",
      reason: "unreachable",
      checkedAtMs: 5,
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed answer as an invalid response", async () => {
    const onError = vi.fn();
    const fetchStatus = appUpdateFetcher({
      currentVersion: "1.0.0",
      invokeNative: invokeWith(async () => ({ state: "bogus" })),
      now: () => 7,
      onError,
    });
    await expect(fetchStatus()).resolves.toMatchObject({ state: "unknown", reason: "invalid-response" });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("announced version store", () => {
  it("reads and writes the update state file", async () => {
    const files = new Map<string, string>();
    const store = createAnnouncedVersionStore(
      async (name) => files.get(name) ?? null,
      async (name, content) => {
        files.set(name, content);
      },
    );
    await expect(store.get()).resolves.toBeUndefined();
    await store.set("1.2.3");
    expect(files.get("app-update-state.json")).toBe('{"announcedAppVersion":"1.2.3"}');
    await expect(store.get()).resolves.toBe("1.2.3");
    files.set("app-update-state.json", "not json");
    await expect(store.get()).resolves.toBeUndefined();
  });
});

describe("installableStatus", () => {
  const withAsset: AppUpdateStatus = {
    ...(available("1.1.0") as Extract<AppUpdateStatus, { state: "available" }>),
    asset: { archiveUrl: "a", checksumUrl: "b", archiveName: "c.zip" },
  };

  it("drops the installable asset unless the app is bundled", () => {
    expect(installableStatus(withAsset, false)).not.toHaveProperty("asset");
    expect(installableStatus(withAsset, true)).toBe(withAsset);
    const current: AppUpdateStatus = { state: "current", currentVersion: "1", latestVersion: "1", checkedAtMs: 1 };
    expect(installableStatus(current, false)).toBe(current);
  });
});
