import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  newestRolloutFiles,
  parseAntigravityUsage,
  parseClaudeUsage,
  parseCodexRollout,
  readModelUsage,
} from "./model-usage.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "model-usage-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function codexLine(usedPercent: number, weeklyPercent: number, timestamp: string, limitName?: string): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        limit_name: limitName ?? null,
        primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 1_796_185_705 },
        secondary: { used_percent: weeklyPercent, window_minutes: 10_080, resets_at: 1_796_352_337 },
      },
    },
  });
}

describe("Codex rollouts", () => {
  it("reads the last token_count, which carries the current windows", () => {
    const parsed = parseCodexRollout([
      codexLine(10, 50, "2026-12-02T01:00:00.000Z"),
      "not json",
      codexLine(22, 68, "2026-12-02T01:45:13.961Z"),
    ]);
    expect(parsed).toMatchObject({
      limit: "Codex",
      recordedAt: "2026-12-02T01:45:13.961Z",
      windows: [
        { kind: "five_hour", remainingPercent: 78 },
        { kind: "weekly", remainingPercent: 32 },
      ],
    });
    expect(parsed?.windows[0]?.resetsAt).toBe("2026-12-02T04:28:25.000Z");
    expect(parsed?.windows[1]?.resetsAt).toBe("2026-12-04T02:45:37.000Z");
  });

  it("names a named limit and ignores lines without one", () => {
    expect(parseCodexRollout([codexLine(100, 100, "2026-12-02T01:00:00.000Z", "spark")])?.limit).toBe("spark");
    expect(parseCodexRollout(['{"payload":{"type":"token_count"}}'])).toBeUndefined();
    expect(parseCodexRollout([])).toBeUndefined();
  });

  it("finds the newest rollout files day by day", () => {
    const root = temporaryDirectory();
    for (const day of ["2026/12/01", "2026/12/03", "2026/11/30"]) {
      const directory = path.join(root, "sessions", day);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "rollout-b.jsonl"), "{}\n");
      writeFileSync(path.join(directory, "rollout-c.jsonl"), "{}\n");
    }
    const files = newestRolloutFiles(root, 3).map((file) => path.relative(root, file));
    expect(files).toEqual([
      "sessions/2026/12/03/rollout-c.jsonl",
      "sessions/2026/12/03/rollout-b.jsonl",
      "sessions/2026/12/01/rollout-c.jsonl",
    ]);
  });
});

describe("Claude status-line captures", () => {
  const capture = (account: string, email: string, fiveHour: number, weekly: number, at: string, fable?: number) =>
    JSON.stringify({
      ts: at,
      account,
      email,
      fetchedAt: 1_796_260_574,
      five_hour: { pct: fiveHour, resets_at: "2026-12-03T04:00:00.339769+00:00" },
      seven_day: { pct: weekly, resets_at: "2026-12-08T11:00:00.339794+00:00" },
      scoped: fable === undefined ? [] : [{ name: "Fable", pct: fable, resets_at: "2026-12-08T11:00:00.339951+00:00" }],
      lastError: null,
    });

  it("keeps the newest capture per account, with the scoped model limit", () => {
    const parsed = parseClaudeUsage([
      capture("1", "first@example.com", 10, 90, "2026-12-03T10:00:00+09:00", 20),
      capture("2", "second@example.com", 46, 27, "2026-12-03T10:17:48+09:00", 0),
      capture("1", "first@example.com", 2, 95, "2026-12-03T10:23:48+09:00", 26),
    ]);
    expect(parsed?.recordedAt).toBe("2026-12-03T10:23:48+09:00");
    const first = parsed?.rows.find((row) => row.label === "first@example.com");
    expect(first?.windows).toEqual([
      { kind: "five_hour", remainingPercent: 98, resetsAt: "2026-12-03T04:00:00.339Z" },
      { kind: "weekly", remainingPercent: 5, resetsAt: "2026-12-08T11:00:00.339Z" },
      { kind: "scoped", label: "Fable", remainingPercent: 74, resetsAt: "2026-12-08T11:00:00.339Z" },
    ]);
    expect(parsed?.rows.find((row) => row.label === "second@example.com")?.windows[0]).toMatchObject({
      remainingPercent: 54,
    });
  });

  it("marks the account the CLI is signed in to", () => {
    const parsed = parseClaudeUsage(
      [
        capture("1", "first@example.com", 10, 90, "2026-12-03T10:00:00+09:00"),
        capture("2", "second@example.com", 46, 27, "2026-12-03T10:17:48+09:00"),
      ],
      "first@example.com",
    );
    expect(parsed?.rows.map((row) => [row.label, row.active])).toEqual([
      ["first@example.com", true],
      ["second@example.com", undefined],
    ]);
  });

  it("skips captures without a reading", () => {
    expect(parseClaudeUsage([JSON.stringify({ account: "1", lastError: "expired" })])).toBeUndefined();
  });
});

describe("Antigravity usage", () => {
  it("groups the windows by the models they cover and drops the epoch reset", () => {
    const rows = parseAntigravityUsage(
      [
        "Gemini Models\tWeekly Limit Remaining\t97%\t2026-12-08T23:40:29Z",
        "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-03T04:55:30Z",
        "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
        "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
      ].join("\n"),
    );
    expect(rows.map((row) => row.label)).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(rows[0]?.windows).toEqual([
      { kind: "weekly", remainingPercent: 97, resetsAt: "2026-12-08T23:40:29.000Z" },
      { kind: "five_hour", remainingPercent: 97, resetsAt: "2026-12-03T04:55:30.000Z" },
    ]);
    expect(rows[1]?.windows[0]).toEqual({ kind: "weekly", remainingPercent: 100 });
  });

  it("ignores output that is not the table", () => {
    expect(parseAntigravityUsage("Usage of agy:\n  --print")).toEqual([]);
  });
});

describe("the combined report", () => {
  it("reads each provider's trace from the home the app knows", async () => {
    const home = temporaryDirectory();
    const day = path.join(home, ".codex", "sessions", "2026", "12", "03");
    mkdirSync(day, { recursive: true });
    writeFileSync(path.join(day, "rollout-a.jsonl"), `${codexLine(22, 68, "2026-12-02T01:45:13.961Z")}\n`);
    writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "someone@example.com" } }),
    );
    const history = path.join(home, ".claude", "usage-history");
    mkdirSync(history, { recursive: true });
    const month = new Date().toISOString().slice(0, 7);
    writeFileSync(
      path.join(history, `usage-${month}.jsonl`),
      `${JSON.stringify({
        ts: new Date().toISOString(),
        account: "1",
        email: "someone@example.com",
        five_hour: { pct: 10 },
        seven_day: { pct: 40 },
      })}\n`,
    );
    const previousCodex = process.env["CODEX_HOME"];
    const previousClaude = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CODEX_HOME"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const report = await readModelUsage({ home });
      expect(report.sources.map((source) => source.id)).toEqual(["claude", "codex", "antigravity"]);
      expect(report.sources[0]?.rows[0]).toMatchObject({ label: "someone@example.com", active: true });
      expect(report.sources[1]?.rows[0]).toMatchObject({ label: "Codex" });
      expect(report.sources[2]).toMatchObject({ rows: [], note: "cli_missing" });
    } finally {
      if (previousCodex !== undefined) process.env["CODEX_HOME"] = previousCodex;
      if (previousClaude !== undefined) process.env["CLAUDE_CONFIG_DIR"] = previousClaude;
    }
  });

  it("runs the Antigravity CLI for its own answer and reports what it printed", async () => {
    const directory = temporaryDirectory();
    const binary = path.join(directory, "agy");
    writeFileSync(
      binary,
      "#!/bin/sh\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t97%%\\t2026-12-08T23:40:29Z\\n'\n",
    );
    chmodSync(binary, 0o755);
    const report = await readModelUsage({
      home: temporaryDirectory(),
      resolveAntigravity: async () => binary,
    });
    expect(report.sources[2]).toMatchObject({
      id: "antigravity",
      rows: [{ label: "Gemini Models", windows: [{ kind: "weekly", remainingPercent: 97 }] }],
    });
  });

  it("runs the Antigravity CLI once for reads that arrive while it is still running", async () => {
    const directory = temporaryDirectory();
    const binary = path.join(directory, "agy");
    const runs = path.join(directory, "runs");
    writeFileSync(
      binary,
      `#!/bin/sh\necho run >> '${runs}'\nsleep 0.4\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t97%%\\t2026-12-08T23:40:29Z\\n'\n`,
    );
    chmodSync(binary, 0o755);
    const options = { home: temporaryDirectory(), resolveAntigravity: async () => binary };
    const reports = await Promise.all([readModelUsage(options), readModelUsage(options), readModelUsage(options)]);
    expect(readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
    for (const report of reports) expect(report.sources[2]?.rows[0]).toMatchObject({ label: "Gemini Models" });
    // and what it answered is kept, as before: a later read runs nothing
    await readModelUsage(options);
    expect(readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("reports a CLI that cannot answer instead of failing the whole read", async () => {
    const report = await readModelUsage({
      home: temporaryDirectory(),
      resolveAntigravity: async () => path.join(temporaryDirectory(), "missing-agy"),
    });
    expect(report.sources[2]).toMatchObject({ rows: [], note: "cli_failed" });
    expect(report.sources[0]).toMatchObject({ rows: [], note: "no_local_record" });
  });
});
