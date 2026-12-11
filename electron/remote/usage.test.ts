import { describe, expect, it, vi } from "vitest";
import type { ModelUsageReport } from "../../shared/model-usage.js";
import { runRemoteOperation, type RemoteOperationsHost } from "./operations.js";
import {
  REMOTE_USAGE_TTL_MS,
  cachedModelUsage,
  redactModelUsageForRemote,
  withModelUsage,
} from "./usage.js";

const FIRST_EMAIL = "owner@example.com";
const SECOND_EMAIL = "other.person@example.org";

function report(readAt = "2026-12-11T00:00:00.000Z"): ModelUsageReport {
  return {
    readAt,
    sources: [
      {
        id: "claude",
        label: "Claude",
        rowKind: "account",
        rows: [
          {
            label: FIRST_EMAIL,
            active: true,
            windows: [
              { kind: "five_hour", remainingPercent: 12, resetsAt: "2026-12-11T03:00:00.000Z" },
              { kind: "weekly", remainingPercent: 60 },
            ],
          },
          { label: SECOND_EMAIL, windows: [{ kind: "scoped", label: "Fable", remainingPercent: 80 }] },
        ],
        recordedAt: "2026-12-11T00:00:00.000Z",
      },
      { id: "codex", label: "Codex", rows: [{ label: "Codex", windows: [{ kind: "weekly", remainingPercent: 90 }] }] },
      {
        id: "antigravity",
        label: "Antigravity",
        rowKind: "group",
        rows: [{ label: "Gemini Models", windows: [{ kind: "weekly", remainingPercent: 97 }] }],
      },
    ],
  };
}

describe("redactModelUsageForRemote", () => {
  it("sends no account name, whichever field the report carries it in", () => {
    const text = JSON.stringify(redactModelUsageForRemote(report()));
    expect(text).not.toContain(FIRST_EMAIL);
    expect(text).not.toContain(SECOND_EMAIL);
    expect(text).not.toContain("@");
  });

  it("keeps every window, the in-use mark and the order, and tells accounts apart by place", () => {
    const claude = redactModelUsageForRemote(report()).sources[0]!;
    expect(claude.rows.map((row) => row.label)).toEqual(["#1", "#2"]);
    expect(claude.rows.map((row) => row.active)).toEqual([true, undefined]);
    expect(claude.rows[0]!.windows).toEqual(report().sources[0]!.rows[0]!.windows);
    expect(claude.recordedAt).toBe("2026-12-11T00:00:00.000Z");
    // two cards cannot share a React key, so the labels stay distinct
    expect(new Set(claude.rows.map((row) => row.label)).size).toBe(2);
  });

  it("leaves the providers that meter no account as they are", () => {
    const [, codex, antigravity] = redactModelUsageForRemote(report()).sources;
    expect(codex).toEqual(report().sources[1]);
    expect(antigravity).toEqual(report().sources[2]);
  });

  it("covers any account-metered provider, not only Claude by name", () => {
    const text = JSON.stringify(
      redactModelUsageForRemote({
        readAt: "x",
        sources: [{ id: "codex", label: "Codex", rowKind: "account", rows: [{ label: FIRST_EMAIL, windows: [] }] }],
      }),
    );
    expect(text).not.toContain(FIRST_EMAIL);
  });

  it("does not touch the report the host keeps", () => {
    const original = report();
    redactModelUsageForRemote(original);
    expect(original.sources[0]!.rows[0]!.label).toBe(FIRST_EMAIL);
  });
});

describe("cachedModelUsage", () => {
  it("answers every device from one read inside the TTL, and reads again after it", async () => {
    let clock = 1_000;
    const read = vi.fn(async () => report());
    const cached = cachedModelUsage(read, { now: () => clock });
    await cached();
    clock += REMOTE_USAGE_TTL_MS - 1;
    await cached();
    await cached();
    expect(read).toHaveBeenCalledTimes(1);
    clock += 1;
    await cached();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("lets devices that ask during a read wait for it instead of starting their own", async () => {
    let finish!: (value: ModelUsageReport) => void;
    const read = vi.fn(() => new Promise<ModelUsageReport>((resolve) => (finish = resolve)));
    const cached = cachedModelUsage(read);
    const asks = [cached(), cached(), cached()];
    expect(read).toHaveBeenCalledTimes(1);
    finish(report());
    const reports = await Promise.all(asks);
    expect(new Set(reports).size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps no failure: the next ask reads again", async () => {
    const read = vi
      .fn<() => Promise<ModelUsageReport>>()
      .mockRejectedValueOnce(new Error("disk"))
      .mockResolvedValue(report());
    const cached = cachedModelUsage(read);
    await expect(cached()).rejects.toThrow("disk");
    await expect(cached()).resolves.toEqual(report());
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("turns a read that throws at once into a rejection, not an exception", async () => {
    const cached = cachedModelUsage(() => {
      throw new Error("sync");
    });
    await expect(cached()).rejects.toThrow("sync");
  });
});

describe("withModelUsage", () => {
  it("adds the reading and keeps the router's own methods working on the router", async () => {
    class Router {
      private readonly sessions = ["s-1"];
      async listSessions() {
        return this.sessions;
      }
      hiddenFromRemote(id: string) {
        return id === "hidden" && this.sessions.length > 0;
      }
    }
    const read = vi.fn(async () => report());
    const host = withModelUsage(new Router() as unknown as RemoteOperationsHost, read);
    await expect(host.listSessions()).resolves.toEqual(["s-1"]);
    expect(host.hiddenFromRemote?.("hidden")).toBe(true);
    await host.readModelUsage?.();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("the usage operation", () => {
  it("hands a device the redacted report, whatever the host returns", async () => {
    const host = { readModelUsage: async () => report() } as unknown as RemoteOperationsHost;
    const result = await runRemoteOperation(host, "usage", {}, undefined);
    expect(JSON.stringify(result)).not.toContain("@");
    expect((result as ModelUsageReport).sources.map((source) => source.id)).toEqual(["claude", "codex", "antigravity"]);
  });

  it("says so when the host cannot read the providers", async () => {
    await expect(runRemoteOperation({} as RemoteOperationsHost, "usage", {}, undefined)).rejects.toThrow(
      /not available/u,
    );
  });
});
