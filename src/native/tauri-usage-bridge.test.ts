import { describe, expect, it, vi } from "vitest";
import { buildNativeModelUsageReport, createTauriUsageBridge } from "./tauri-usage-bridge";

describe("buildNativeModelUsageReport", () => {
  it("builds report entries from native file tails and antigravity output", () => {
    const nowMs = Date.UTC(2026, 11, 15, 12);
    const codexLine = JSON.stringify({
      timestamp: "2026-12-15T10:00:00Z",
      payload: {
        rate_limits: {
          limit_name: "Pro",
          primary: { window_minutes: 300, used_percent: 25, resets_at: 1_766_000_000 },
        },
      },
    });
    const claudeLine = JSON.stringify({
      account: "me@example.com",
      ts: "2026-12-15T09:00:00Z",
      five_hour: { pct: 40, resets_at: "2026-12-15T14:00:00Z" },
    });
    const report = buildNativeModelUsageReport({
      nowMs,
      codexTails: [codexLine],
      claudeMonths: [{ month: "2026-12", tail: claudeLine }],
      claudeSignedInAs: "me@example.com",
      antigravity: {
        installed: true,
        ok: true,
        stdout: "Gemini\tFive hour\t20%\t\n",
        recordedAtMs: nowMs,
      },
    });
    expect(report.readAt).toBe(new Date(nowMs).toISOString());
    const codex = report.sources.find((source) => source.id === "codex")!;
    expect(codex.rows[0]).toMatchObject({ label: "Pro" });
    expect(codex.rows[0]!.windows[0]).toMatchObject({ kind: "five_hour", remainingPercent: 75 });
    const claude = report.sources.find((source) => source.id === "claude")!;
    expect(claude.rows[0]).toMatchObject({ label: "me@example.com", active: true });
    expect(claude.rows[0]!.windows[0]).toMatchObject({ kind: "five_hour", remainingPercent: 60 });
    const antigravity = report.sources.find((source) => source.id === "antigravity")!;
    expect(antigravity.rows[0]!.windows[0]).toMatchObject({ kind: "five_hour", remainingPercent: 20 });
  });

  it("reports missing local records and CLI status honestly", () => {
    const report = buildNativeModelUsageReport({
      nowMs: Date.UTC(2026, 11, 15, 12),
      codexTails: [],
      claudeMonths: [],
      claudeSignedInAs: null,
      antigravity: { installed: false, ok: false, stdout: "", recordedAtMs: 0 },
    });
    expect(report.sources).toMatchObject([
      { id: "claude", rows: [], note: "no_local_record" },
      { id: "codex", rows: [], note: "no_local_record" },
      { id: "antigravity", rows: [], note: "cli_missing" },
    ]);
  });
});

describe("createTauriUsageBridge", () => {
  it("shares one native read between concurrent callers and reads again afterwards", async () => {
    let release: (() => void) | undefined;
    const invokeNative = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ nowMs: 1, codexTails: [], claudeMonths: [], claudeSignedInAs: null, antigravity: { installed: false } });
        }),
    );
    const bridge = createTauriUsageBridge(() => 1, invokeNative as never);
    const first = bridge.read();
    const second = bridge.read();
    expect(invokeNative).toHaveBeenCalledTimes(1);
    release?.();
    expect(await first).toBe(await second);
    void bridge.read();
    expect(invokeNative).toHaveBeenCalledTimes(2);
    release?.();
  });
});
