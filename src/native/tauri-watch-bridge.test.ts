import { describe, expect, it } from "vitest";
import { createTauriWatchBridge } from "./tauri-watch-bridge";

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

  it("rejects partial corruption without overwriting it", async () => {
    let writes = 0;
    const raw = JSON.stringify({ records: [{ watch: { id: "broken" } }] });
    const bridge = createTauriWatchBridge({
      readStore: async () => raw,
      writeStore: async () => { writes += 1; },
      runGh: async () => { throw new Error("must not poll"); },
      now: () => T0, startTimer: false,
    });
    await expect(bridge.read()).rejects.toThrow();
    expect(writes).toBe(0);
  });
});
