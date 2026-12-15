import { describe, expect, it } from "vitest";
import { parseJobsReport } from "./jobs-report";

const REPORT = [
  "Background Jobs",
  "Running: 2",
  "",
  "```text",
  "[bg-1] bash (running) \u2014 2m 3s",
  "\u2502 npm run dev -- --port 5173",
  "[RustCore] task (running) \u2014 31m 4s RustCore",
  "\u251c\u2500 RustCore",
  "  Implement the Rust OMP backend",
  "[bg-0] bash (completed) \u2014 12s",
  "  npm test",
  "```",
].join("\n");

describe("parseJobsReport", () => {
  it("reads each job's id, kind, status, time and first line of what it runs", () => {
    expect(parseJobsReport(REPORT, 10_000_000)).toEqual([
      { id: "bg-1", type: "bash", status: "running", elapsed: "2m 3s", startedAtMs: 10_000_000 - 123_000, detail: "npm run dev -- --port 5173" },
      { id: "RustCore", type: "task", status: "running", elapsed: "31m 4s", startedAtMs: 10_000_000 - 1_864_000, agentId: "RustCore", detail: "Implement the Rust OMP backend" },
      { id: "bg-0", type: "bash", status: "completed", elapsed: "12s", detail: "npm test" },
    ]);
  });

  it("reads no jobs as an empty list and anything else as unknown", () => {
    expect(parseJobsReport("No background jobs running. (Background jobs run async tools)")).toEqual([]);
    expect(parseJobsReport("Unknown command: /jobs")).toBeUndefined();
  });
});
