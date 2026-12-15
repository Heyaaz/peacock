import { describe, expect, it } from "vitest";
import {
  LONG_IDLE_MS,
  acpProcessSessionKey,
  heaviestChild,
  isLongIdle,
  parseResourceSnapshot,
  resourceSessionMatches,
  sessionIdleMs,
} from "./resource-usage.js";

function snapshotFixture(): Record<string, unknown> {
  return {
    takenAtMs: 1_000,
    memoryMetric: "footprint",
    cpuSource: "ps",
    system: { totalBytes: 17_179_869_184, pressure: "warning", availablePercent: 23 },
    app: {
      pid: 100,
      webkit: "attributed",
      memoryBytes: 400,
      cpuPercent: 5,
      processCount: 2,
      top: [{ pid: 100, name: "peacock-native", memoryBytes: 300, cpuPercent: 4, metric: "footprint" }],
    },
    terminalHost: null,
    terminalError: null,
    sessions: [
      {
        kind: "omp",
        id: "n1",
        pid: 200,
        state: "running",
        memoryBytes: 1_000,
        cpuPercent: 40,
        processCount: 2,
        top: [
          { pid: 201, name: "java", memoryBytes: 900, cpuPercent: 39, metric: "footprint" },
          { pid: 200, name: "omp", memoryBytes: 100, cpuPercent: 1, metric: "footprint" },
        ],
      },
    ],
    others: [],
  };
}

describe("parseResourceSnapshot", () => {
  it("accepts the snapshot the native side sends", () => {
    const snapshot = parseResourceSnapshot(snapshotFixture());
    expect(snapshot.system.pressure).toBe("warning");
    expect(snapshot.sessions[0]).toMatchObject({ kind: "omp", id: "n1", pid: 200, processCount: 2 });
    expect(snapshot.terminalHost).toBeNull();
  });

  it("names the field that does not fit", () => {
    const broken = snapshotFixture();
    (broken.sessions as Array<Record<string, unknown>>)[0]!.kind = "docker";
    expect(() => parseResourceSnapshot(broken)).toThrow("sessions[0].kind");
    expect(() => parseResourceSnapshot({ ...snapshotFixture(), memoryMetric: "vsz" })).toThrow("memoryMetric");
    expect(() => parseResourceSnapshot(null)).toThrow("snapshot");
  });

  it("keeps a missing pid and an unreadable pressure as unknown", () => {
    const value = snapshotFixture();
    (value.sessions as Array<Record<string, unknown>>)[0]!.pid = null;
    (value.system as Record<string, unknown>).pressure = null;
    const snapshot = parseResourceSnapshot(value);
    expect(snapshot.sessions[0]!.pid).toBeNull();
    expect(snapshot.system.pressure).toBeNull();
  });
});

describe("idle sessions", () => {
  const now = 10 * LONG_IDLE_MS;

  it("counts idle time from the last activity of a session that is not working", () => {
    expect(sessionIdleMs({ status: "idle", updatedAtMs: now - 5_000 }, now)).toBe(5_000);
    expect(sessionIdleMs({ status: "running", updatedAtMs: 0 }, now)).toBe(0);
    expect(sessionIdleMs({ status: "idle" }, now)).toBeNull();
  });

  it("marks a session that has rested past the threshold", () => {
    expect(isLongIdle({ status: "idle", updatedAtMs: now - LONG_IDLE_MS }, now)).toBe(true);
    expect(isLongIdle({ status: "waiting", updatedAtMs: now - LONG_IDLE_MS - 1 }, now)).toBe(true);
    expect(isLongIdle({ status: "idle", updatedAtMs: now - LONG_IDLE_MS + 1 }, now)).toBe(false);
    expect(isLongIdle({ status: "starting", updatedAtMs: 0 }, now)).toBe(false);
    expect(isLongIdle({ status: "failed" }, now)).toBe(false);
  });
});

describe("matching usage to sessions", () => {
  it("matches agent and terminal sessions by id and Antigravity by its process id", () => {
    expect(resourceSessionMatches({ kind: "omp", id: "n1" }, "n1")).toBe(true);
    expect(resourceSessionMatches({ kind: "terminal", id: "terminal-a" }, "terminal-b")).toBe(false);
    expect(acpProcessSessionKey("acp_s:1-m0x1y2-3")).toBe("acp_s:1");
    expect(resourceSessionMatches({ kind: "acp", id: "acp-1-lq2w3e-7" }, "acp-1")).toBe(true);
    expect(resourceSessionMatches({ kind: "acp", id: "acp_1-lq2w3e-7" }, "acp:1")).toBe(true);
    expect(resourceSessionMatches({ kind: "acp", id: "acp-1-lq2w3e-7" }, "acp-12")).toBe(false);
  });

  it("names the heaviest child rather than the session process itself", () => {
    const snapshot = parseResourceSnapshot(snapshotFixture());
    expect(heaviestChild(snapshot.sessions[0]!)?.name).toBe("java");
    expect(heaviestChild({ ...snapshot.sessions[0]!, top: [snapshot.sessions[0]!.top[1]!] })).toBeUndefined();
  });
});
