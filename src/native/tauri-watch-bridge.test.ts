import { describe, expect, it, vi } from "vitest";
import { browserWakeSource, createTauriWatchBridge } from "./tauri-watch-bridge";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-15T00:00:00.000Z");

function pull(extra: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Add widget",
    url: "https://github.com/acme/widgets/pull/12",
    state: "OPEN",
    author: { login: "me" },
    headRefOid: "aaa",
    statusCheckRollup: [],
    reviews: [],
    ...extra,
  };
}

describe("createTauriWatchBridge", () => {
  it("creates a watch, looks it up through the native runner, and records findings", async () => {
    const store = new Map<string, string>();
    let current = T0;
    let id = 0;
    const answers = [pull(), pull({ statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] })];
    const changed: string[][] = [];
    const bridge = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      runGh: async () => {
        const answer = answers.shift();
        if (!answer) throw new Error("no answer queued");
        return answer;
      },
      now: () => current,
      newId: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, "0")}`,
      startTimer: false,
      notify: (state) => changed.push(state.findings.map((finding) => finding.id)),
    });
    bridge.onChanged(() => undefined);
    await bridge.read();
    const watch = await bridge.create({
      repo: "acme/widgets",
      number: 12,
      title: "Add widget",
      workspace: "/tmp/w",
    });
    expect(watch).toMatchObject({ status: "active", baselined: false, ci: true, reviews: true });
    await (bridge as unknown as { tick: () => Promise<void> }).tick();
    expect((await bridge.read()).watches[0]).toMatchObject({ baselined: true });
    current = T0 + HOUR;
    await (bridge as unknown as { tick: () => Promise<void> }).tick();
    const state = await bridge.read();
    expect(state.findings).toHaveLength(1);
    expect(state.findings[0]).toMatchObject({ check: "lint", kind: "ci-failed" });
    await bridge.markSeen([state.findings[0]!.id]);
    await bridge.feedback({ findingId: state.findings[0]!.id, verdict: "useful" });
    const after = await bridge.read();
    expect(after.findings[0]?.seenAt).toBeTruthy();
    expect(after.findings[0]?.feedback?.verdict).toBe("useful");
    await bridge.dismiss(after.findings[0]!.id);
    expect((await bridge.read()).findings[0]?.dismissedAt).toBeTruthy();
    expect(changed.length).toBeGreaterThan(0);
    const persisted = JSON.parse(store.get("watch-state.json")!);
    expect(persisted.records).toHaveLength(1);
  });

  it("does not replace watch state when storage cannot be read", async () => {
    let writes = 0;
    const bridge = createTauriWatchBridge({
      readStore: async () => { throw new Error("read failed"); },
      writeStore: async () => { writes += 1; },
      runGh: async () => { throw new Error("must not poll"); },
      now: () => T0, startTimer: false,
    });
    await expect(bridge.read()).rejects.toThrow("read failed");
    expect(writes).toBe(0);
  });

  it("skips a broken record, loads the rest, and keeps the broken one when saving", async () => {
    const good = {
      version: 1,
      watch: {
        id: "00000000-0000-4000-8000-000000000001",
        repo: "acme/widgets",
        number: 12,
        title: "Add widget",
        url: "https://github.com/acme/widgets/pull/12",
        ci: true,
        reviews: true,
        delivery: "immediate",
        status: "active",
        mutes: [],
        notes: [],
        baselined: true,
        createdAt: new Date(T0).toISOString(),
      },
      findings: [],
    };
    const broken = { watch: { id: "broken" } };
    const store = new Map<string, string>([
      ["watch-state.json", JSON.stringify({ lastDigestAt: new Date(T0).toISOString(), records: [broken, good] })],
    ]);
    const logs: string[] = [];
    const bridge = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      runGh: async () => {
        throw new Error("must not poll");
      },
      now: () => T0,
      startTimer: false,
      log: (message) => logs.push(message),
    });
    const state = await bridge.read();
    expect(state.watches.map((watch) => watch.id)).toEqual([good.watch.id]);
    expect(logs).toEqual([expect.stringContaining("invalid record")]);
    await bridge.setEnabled(false);
    const persisted = JSON.parse(store.get("watch-state.json")!);
    expect(persisted.records).toHaveLength(1);
    expect(persisted.skipped).toEqual([broken]);
  });

  it("keeps an unreadable state file as a backup and starts from the defaults", async () => {
    const store = new Map<string, string>([["watch-state.json", "{not json"]]);
    const logs: string[] = [];
    const bridge = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      runGh: async () => {
        throw new Error("must not poll");
      },
      now: () => T0,
      startTimer: false,
      log: (message) => logs.push(message),
    });
    const state = await bridge.read();
    expect(state.watches).toEqual([]);
    expect(state.enabled).toBe(true);
    expect(store.get("watch-state-corrupt-" + T0 + ".json")).toBe("{not json");
    expect(logs[0]).toContain("could not be parsed");
  });

  it("logs a watch that cannot be updated during a tick", async () => {
    const store = new Map<string, string>();
    let current = T0;
    const created = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      runGh: async () => pull(),
      now: () => current,
      newId: () => "00000000-0000-4000-8000-000000000001",
      startTimer: false,
    });
    await created.read();
    const watch = await created.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    current = T0 + 30 * 60_000;
    const logs: string[] = [];
    const failing = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async () => {
        throw new Error("disk full");
      },
      runGh: async () => pull(),
      now: () => current,
      startTimer: false,
      log: (message) => logs.push(message),
    });
    await (failing as unknown as { tick: () => Promise<void> }).tick();
    expect(logs).toContain(`watch ${watch.id} could not be updated: disk full`);
  });

  it("logs a watch digest that cannot be written during a tick", async () => {
    const store = new Map<string, string>([
      ["watch-state.json", JSON.stringify({ lastDigestAt: new Date(T0).toISOString(), records: [] })],
    ]);
    const logs: string[] = [];
    const bridge = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async () => {
        throw new Error("disk full");
      },
      runGh: async () => {
        throw new Error("must not poll");
      },
      now: () => T0 + 30 * 24 * HOUR,
      startTimer: false,
      log: (message) => logs.push(message),
    });
    await (bridge as unknown as { tick: () => Promise<void> }).tick();
    expect(logs).toContain("watch digest could not be written: disk full");
  });

  it("does not continue when the unreadable state cannot be kept as a backup", async () => {
    const writes: string[] = [];
    const bridge = createTauriWatchBridge({
      readStore: async () => "[]",
      writeStore: async (name) => {
        writes.push(name);
        throw new Error("disk full");
      },
      runGh: async () => {
        throw new Error("must not poll");
      },
      now: () => T0,
      startTimer: false,
      log: () => undefined,
    });
    await expect(bridge.read()).rejects.toThrow("disk full");
    expect(writes).toEqual(["watch-state-corrupt-" + T0 + ".json"]);
  });

  it("announces new findings with a localized title and body", async () => {
    const store = new Map<string, string>();
    let current = T0;
    let id = 0;
    const answers = [pull(), pull({ statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] })];
    const heard: { message: string; notice?: { title: string; subtitle?: string; body: string } }[] = [];
    const bridge = createTauriWatchBridge({
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      runGh: async () => answers.shift()!,
      now: () => current,
      newId: () => "00000000-0000-4000-8000-" + String((id += 1)).padStart(12, "0"),
      startTimer: false,
      language: () => "ko",
      announce: (message, notice) => heard.push({ message, notice }),
    });
    await bridge.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    const tick = (bridge as unknown as { tick: () => Promise<void> }).tick;
    await tick();
    current = T0 + HOUR;
    await tick();
    expect(heard).toHaveLength(1);
    expect(heard[0]!.notice).toEqual({
      title: "acme/widgets #12",
      subtitle: "Add widget",
      body: "CI 실패: lint",
    });
    expect(heard[0]!.message).toBe("acme/widgets #12 — Add widget — CI 실패: lint");
  });

  describe("waking after sleep", () => {
    it("looks again shortly after a wake signal instead of waiting for the next tick", async () => {
      vi.useFakeTimers();
      try {
        const store = new Map<string, string>();
        let current = T0;
        let id = 0;
        const polled: number[] = [];
        let wake: (() => void) | undefined;
        const bridge = createTauriWatchBridge({
          readStore: async (name) => store.get(name) ?? null,
          writeStore: async (name, content) => {
            store.set(name, content);
          },
          runGh: async () => {
            polled.push(current);
            return pull();
          },
          now: () => current,
          newId: () => "00000000-0000-4000-8000-" + String((id += 1)).padStart(12, "0"),
          tickMs: 6 * HOUR,
          startDelayMs: 1_000,
          wakeDelayMs: 5_000,
          subscribeWake: (listener) => {
            wake = listener;
            return () => undefined;
          },
        });
        await bridge.read();
        await bridge.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
        await vi.advanceTimersByTimeAsync(10);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(polled).toHaveLength(1);
        current = T0 + 2 * HOUR;
        wake?.();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(polled).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(polled).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("turns browser visibility, network and clock jumps into wake signals", () => {
      vi.useFakeTimers();
      try {
        const windowTarget = new EventTarget();
        const documentTarget = Object.assign(new EventTarget(), { visibilityState: "hidden" });
        vi.stubGlobal("window", windowTarget);
        vi.stubGlobal("document", documentTarget);
        let current = T0;
        let woke = 0;
        const stop = browserWakeSource(() => current)(() => {
          woke += 1;
        });
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        expect(woke).toBe(0);
        documentTarget.visibilityState = "visible";
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        expect(woke).toBe(1);
        windowTarget.dispatchEvent(new Event("online"));
        expect(woke).toBe(2);
        current += 15_000;
        vi.advanceTimersByTime(15_000);
        expect(woke).toBe(2);
        current += 10 * 60_000;
        vi.advanceTimersByTime(15_000);
        expect(woke).toBe(3);
        stop();
        windowTarget.dispatchEvent(new Event("online"));
        expect(woke).toBe(3);
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });
  });
});
