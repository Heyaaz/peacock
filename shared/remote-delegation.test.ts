import { describe, expect, it, vi } from "vitest";
import { RemoteDelegations } from "../src/backend/remote-delegations.js";
import type { AgentSession, DelegationBoard } from "./agent-contract.js";
import { DELEGATION_LIMITS, isDelegationUnreceived, type DelegationRecord } from "./delegation.js";
import {
  parseRemoteDelegations,
  remoteDelegationSignature,
  remoteDelegationSnapshot,
  toRemoteDelegation,
} from "./remote-delegation.js";

const record = (overrides: Partial<DelegationRecord> & { id: string }): DelegationRecord => ({
  requestId: "mcp-request-7",
  conductorSessionId: "conductor",
  agent: "claude",
  access: "write",
  title: "작업",
  state: "completed",
  createdAt: 1,
  updatedAt: 2,
  activityAt: 3,
  seq: 4,
  reportedSeq: 1,
  ...overrides,
});

const secrets: Partial<DelegationRecord> = {
  model: "opus",
  effort: "high",
  base: "dlg-0",
  resumeState: "running",
  workspace: "/Users/me/private/worktrees/w1",
  branch: "themis/dlg-1",
  baseCommit: "abc123",
  repository: "/Users/me/private/repo",
  snapshot: "deadbeef",
  snapshotError: "fatal: /Users/me/private/repo",
  purge: true,
  unconfirmed: true,
  reason: "failed at /Users/me/private/repo",
  answer: "secret answer",
  answerTruncated: true,
  answerPartial: true,
  answerUnread: true,
  ending: { type: "failed", reason: "failed at /Users/me/private/repo", notice: "secret notice" },
  answerFile: "/Users/me/Library/delegation-answer-dlg-1.md",
  changedFiles: ["src/secret.ts"],
  attention: "approve Bash: cat ~/.ssh/id_rsa",
  wake: "sent",
  wakeAttempts: 1,
};

const session = (id: string, extra: Partial<AgentSession> = {}): AgentSession => ({ id, title: id, ...extra }) as AgentSession;

const board = (records: DelegationRecord[], off: string[] = []): DelegationBoard => ({
  list: () => records,
  onChanged: () => () => undefined,
  autoWake: (id) => !off.includes(id),
  setAutoWake: async () => undefined,
});

describe("toRemoteDelegation", () => {
  it("keeps what a screen needs and nothing that names the Mac's files or the worker's words", () => {
    const sent = toRemoteDelegation(
      record({ id: "dlg-1", sessionId: "worker", settledAt: 9, userIntervened: true, ...secrets }),
    );
    expect(sent).toEqual({
      id: "dlg-1",
      requestId: "dlg-1",
      conductorSessionId: "conductor",
      agent: "claude",
      access: "write",
      title: "작업",
      state: "completed",
      createdAt: 1,
      updatedAt: 2,
      activityAt: 3,
      seq: 4,
      reportedSeq: 1,
      sessionId: "worker",
      settledAt: 9,
      userIntervened: true,
    });
    expect(JSON.stringify(sent)).not.toMatch(/secret|private|deadbeef|abc123|mcp-request|ssh/u);
  });
});

describe("a worker the user cancelled", () => {
  it("counts as unreceived on a phone as it does on the Mac", () => {
    const cancelled = record({ id: "dlg-1", state: "cancelled", userCancelled: true });
    expect(isDelegationUnreceived(cancelled)).toBe(true);
    expect(isDelegationUnreceived(toRemoteDelegation(cancelled))).toBe(true);
    expect(toRemoteDelegation(record({ id: "dlg-1", state: "cancelled" }))).not.toHaveProperty("userCancelled");
  });
});

describe("attention on a remote record", () => {
  it("travels, clipped, only while the worker waits for the user", () => {
    const attention = "a".repeat(DELEGATION_LIMITS.attentionLength + 50);
    const sent = toRemoteDelegation(record({ id: "dlg-1", state: "needs_user", attention }));
    expect(sent.attention).toBe("a".repeat(DELEGATION_LIMITS.attentionLength));
    expect(toRemoteDelegation(record({ id: "dlg-2", state: "running", attention }))).not.toHaveProperty("attention");
    expect(toRemoteDelegation(record({ id: "dlg-3", state: "needs_user" }))).not.toHaveProperty("attention");
  });

  it("is read back, and a malformed or misplaced one is dropped without losing the record", () => {
    const row = toRemoteDelegation(record({ id: "dlg-1", state: "needs_user", attention: "approve Bash" }));
    const parsed = parseRemoteDelegations({
      records: [
        row,
        { ...row, id: "dlg-2", attention: 7 },
        { ...row, id: "dlg-3", state: "running" },
        { ...row, id: "dlg-4", attention: "b".repeat(DELEGATION_LIMITS.attentionLength + 1) },
      ],
      autoWakeOff: [],
    })!;
    expect(parsed.records.map((current) => current.attention)).toEqual([
      "approve Bash",
      undefined,
      undefined,
      "b".repeat(DELEGATION_LIMITS.attentionLength),
    ]);
  });

  it("counts as a change of the snapshot", () => {
    const signature = (attention: string) =>
      remoteDelegationSignature({
        records: [toRemoteDelegation(record({ id: "dlg-1", state: "needs_user", attention }))],
        autoWakeOff: [],
      });
    expect(signature("first")).not.toBe(signature("second"));
  });
});

describe("RemoteDelegations", () => {
  it("leaves listeners and records alone when a fetched snapshot says nothing new", () => {
    const delegations = new RemoteDelegations(async () => undefined);
    const listener = vi.fn();
    delegations.onChanged(listener);
    delegations.apply({ records: [], autoWakeOff: [] });
    expect(listener).not.toHaveBeenCalled();
    const snapshot = () => ({
      records: [toRemoteDelegation(record({ id: "dlg-1", state: "needs_user", attention: "approve" }))],
      autoWakeOff: [],
    });
    delegations.apply(snapshot());
    const records = delegations.list();
    delegations.apply(snapshot());
    expect(delegations.list()).toBe(records);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(delegations.revision).toBe(3);
  });
});

describe("remoteDelegationSnapshot", () => {
  it("drops records that touch a session remote devices cannot see", () => {
    const snapshot = remoteDelegationSnapshot(
      board([
        record({ id: "dlg-1", sessionId: "worker" }),
        record({ id: "dlg-2", sessionId: "hidden-worker" }),
        record({ id: "dlg-3", conductorSessionId: "hidden-conductor", sessionId: "other" }),
        record({ id: "dlg-4" }),
      ]),
      [],
      (id) => id.startsWith("hidden"),
    );
    expect(snapshot.records.map((row) => row.id)).toEqual(["dlg-1", "dlg-4"]);
  });

  it("lists the conductors that turned auto wake off, also before they delegated anything", () => {
    const snapshot = remoteDelegationSnapshot(
      board([record({ id: "dlg-1" })], ["conductor", "fresh", "hidden-fresh", "plain"]),
      [
        session("fresh", { orchestrator: true }),
        session("hidden-fresh", { orchestrator: true }),
        session("plain"),
      ],
      (id) => id.startsWith("hidden"),
    );
    expect(snapshot.autoWakeOff).toEqual(["conductor", "fresh"]);
  });

  it("changes its signature only for what a screen can show", () => {
    const first = remoteDelegationSnapshot(board([record({ id: "dlg-1" })]), [], () => false);
    const touched = remoteDelegationSnapshot(board([record({ id: "dlg-1", updatedAt: 50, activityAt: 60 })]), [], () => false);
    const moved = remoteDelegationSnapshot(board([record({ id: "dlg-1", state: "failed" })]), [], () => false);
    const off = remoteDelegationSnapshot(board([record({ id: "dlg-1" })], ["conductor"]), [], () => false);
    expect(remoteDelegationSignature(touched)).toBe(remoteDelegationSignature(first));
    expect(remoteDelegationSignature(moved)).not.toBe(remoteDelegationSignature(first));
    expect(remoteDelegationSignature(off)).not.toBe(remoteDelegationSignature(first));
  });
});

describe("parseRemoteDelegations", () => {
  it("reads a snapshot back and leaves out rows it cannot use", () => {
    const sent = remoteDelegationSnapshot(board([record({ id: "dlg-1", sessionId: "worker" })], ["conductor"]), [], () => false);
    expect(parseRemoteDelegations(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
    expect(
      parseRemoteDelegations({ records: [{ id: "x" }, null, sent.records[0]], autoWakeOff: [1, "conductor"] }),
    ).toEqual(sent);
  });

  it("refuses anything that is not a snapshot", () => {
    for (const value of [undefined, null, 3, "x", [], {}, { records: "no", autoWakeOff: [] }]) {
      expect(parseRemoteDelegations(value)).toBeUndefined();
    }
  });
});
