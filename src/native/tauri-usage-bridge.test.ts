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

describe("buildNativeModelUsageReport with live omp usage", () => {
  const nowMs = Date.UTC(2026, 11, 16, 7);
  const rollout = JSON.stringify({
    timestamp: "2026-12-14T10:00:00Z",
    payload: { rate_limits: { limit_name: "Old", primary: { window_minutes: 300, used_percent: 10 } } },
  });
  const ompStdout = JSON.stringify({
    generatedAt: nowMs,
    reports: [
      {
        provider: "openai-codex",
        fetchedAt: nowMs - 1000,
        limits: [
          {
            id: "openai-codex:primary",
            label: "5 hours",
            scope: { provider: "openai-codex", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 hours", durationMs: 18_000_000, resetsAt: nowMs + 3_600_000 },
            amount: { used: 100, limit: 100, usedFraction: 1, unit: "percent" },
          },
          {
            id: "openai-codex:secondary",
            label: "7 days",
            scope: { provider: "openai-codex", windowId: "7d", shared: true },
            window: { id: "7d", label: "7 days", durationMs: 604_800_000 },
            amount: { used: 32, limit: 100, unit: "percent" },
          },
          {
            id: "openai-codex:spark:primary",
            label: "5 hours (Spark)",
            scope: { provider: "openai-codex", tier: "spark", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 hours", durationMs: 18_000_000 },
            amount: { usedFraction: 0.5, unit: "percent" },
          },
        ],
        metadata: { email: "codex@example.com", planType: "plus" },
      },
    ],
  });
  const base = {
    nowMs,
    codexTails: [rollout],
    claudeMonths: [],
    claudeSignedInAs: "me@example.com",
    antigravity: { installed: false, ok: false, stdout: "", recordedAtMs: 0 },
  };

  it("prefers live omp limits over the local Codex record", () => {
    const report = buildNativeModelUsageReport({
      ...base,
      omp: { installed: true, ok: true, stdout: `warning\n${ompStdout}`, recordedAtMs: nowMs },
    });
    const codex = report.sources.find((source) => source.id === "codex")!;
    expect(codex).toMatchObject({ rowKind: "account", recordedAt: new Date(nowMs - 1000).toISOString() });
    expect(codex.rows).toEqual([
      {
        label: "codex@example.com",
        windows: [
          { kind: "five_hour", remainingPercent: 0, resetsAt: new Date(nowMs + 3_600_000).toISOString() },
          { kind: "weekly", remainingPercent: 68 },
          { kind: "scoped", label: "5 hours (Spark)", remainingPercent: 50 },
        ],
      },
    ]);
  });

  it("falls back to local records when omp cannot report", () => {
    const report = buildNativeModelUsageReport({
      ...base,
      omp: { installed: true, ok: false, stdout: "", recordedAtMs: nowMs },
    });
    const codex = report.sources.find((source) => source.id === "codex")!;
    expect(codex.rows[0]).toMatchObject({ label: "Old" });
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
