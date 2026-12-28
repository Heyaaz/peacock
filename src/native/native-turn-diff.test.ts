import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";
import { NativeTurnBaselines, changedFilesFromDiff } from "./native-turn-diff";

const session = (status: AgentSession["status"], extra: Partial<AgentSession> = {}): AgentSession =>
  ({ id: "s1", title: "s", workspace: "/work", runtime: "omp-rpc", agentKind: "omp", status, capabilities: { git: true }, ...extra }) as unknown as AgentSession;

const updated = (value: AgentSession): AgentEvent => ({ type: "session.updated", session: value });

describe("NativeTurnBaselines", () => {
  it("parses git diff output into changed files", () => {
    expect(changedFilesFromDiff("diff --git a/a b c.ts b/a b c.ts\n+x\ndiff --git a/y b/y\n-z\n").map((file) => file.path)).toEqual([
      "a b c.ts",
      "y",
    ]);
  });

  it("reports a lost baseline and a repository that grew too large", async () => {
    const snapshot = vi
      .fn()
      .mockResolvedValueOnce({ kind: "tree", tree: "a".repeat(40) })
      .mockResolvedValueOnce({ kind: "tree", tree: "b".repeat(40) })
      .mockResolvedValueOnce({ kind: "unavailable", reason: "too-large", detail: "untracked > 5000" });
    let present = false;
    const git = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === "cat-file" && !present) throw new Error("missing");
      return "";
    });
    const baselines = new NativeTurnBaselines({ snapshot, git });
    baselines.seed([session("idle")]);
    baselines.observe(updated(session("running")));
    await baselines.idle();
    expect(await baselines.diff("s1")).toMatchObject({ scope: "turn", files: [], turn: { state: "unavailable", reason: "lost" } });
    baselines.observe(updated(session("idle")));
    baselines.observe(updated(session("running")));
    await baselines.idle();
    present = true;
    expect((await baselines.diff("s1")).turn).toEqual({ state: "unavailable", reason: "too-large", detail: "untracked > 5000" });
  });

  it("takes a baseline when a codex turn starts", async () => {
    const snapshot = vi.fn().mockResolvedValue({ kind: "tree", tree: "a".repeat(40) });
    const baselines = new NativeTurnBaselines({ snapshot, git: vi.fn(async () => "") });
    const codex = session("idle", { agentKind: "codex", runtime: "herdr" });
    baselines.seed([codex]);
    baselines.observe(updated({ ...codex, status: "running" }));
    await baselines.idle();
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("does not track agents that cannot report a turn and forgets deleted sessions", async () => {
    const snapshot = vi.fn();
    const baselines = new NativeTurnBaselines({ snapshot, git: vi.fn() });
    const agy = session("idle", { agentKind: "antigravity" });
    baselines.seed([agy]);
    baselines.observe(updated({ ...agy, status: "running" }));
    expect(baselines.state("s1")).toEqual({ state: "unavailable", reason: "unsupported" });
    expect(snapshot).not.toHaveBeenCalled();
    baselines.observe({ type: "session.deleted", sessionId: "s1" });
    expect(baselines.state("s1")).toEqual({ state: "unavailable", reason: "no-turn" });
  });
});
