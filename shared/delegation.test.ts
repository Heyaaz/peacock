import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "./agent-contract.js";
import {
  DELEGATION_LIMITS,
  DELEGATION_NO_ANSWER_NOTE,
  DELEGATION_PARTIAL_NOTE,
  DELEGATION_UNREAD_NOTE,
  DELEGATION_USER_CANCELLED_NOTE,
  applyDelegationEvent,
  delegationLimitFault,
  delegatedLaunch,
  delegationPermission,
  delegationView,
  hasLiveBaseReference,
  holdsDelegationSlot,
  isDelegationAcknowledged,
  isDelegationResting,
  isDelegationSettled,
  markDelegationWake,
  parseDelegationRecord,
  parseDelegationStore,
  partialAnswer,
  prunableDelegations,
  serializeDelegationStore,
  truncateAnswer,
  turnAnswer,
  unreceivedDelegations,
  wakeCandidates,
  isDelegationWakeText,
  wakeList,
  type DelegationEvent,
  type DelegationRecord,
  type DelegationState,
} from "./delegation";

function record(patch: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    id: "dlg-1",
    requestId: "req-1",
    conductorSessionId: "conductor",
    agent: "claude",
    access: "read",
    title: "t",
    state: "starting",
    createdAt: 1,
    updatedAt: 1,
    activityAt: 1,
    seq: 0,
    reportedSeq: 0,
    ...patch,
  };
}

function run(start: DelegationRecord, ...events: DelegationEvent[]): DelegationRecord {
  return events.reduce((current, event, index) => applyDelegationEvent(current, event, 100 + index), start);
}

const ACTIVE: DelegationState[] = ["starting", "submitted", "running", "needs_user", "cancelling"];

describe("delegation state machine", () => {
  it("goes starting, submitted, running, completed only with an answer", () => {
    const submitted = run(record(), { type: "session", sessionId: "w" }, { type: "submitted" });
    expect(submitted.state).toBe("submitted");
    const running = run(submitted, { type: "working" });
    expect(running.state).toBe("running");
    const done = run(running, { type: "answered", answer: "결과" });
    expect(done).toMatchObject({ state: "completed", answer: "결과", seq: 1 });
  });

  it("fails with no_answer when the finished turn left no text", () => {
    for (const answer of ["", "   \n"]) {
      const done = run(record({ state: "running" }), { type: "answered", answer });
      expect(done).toMatchObject({ state: "failed", reason: "no_answer" });
      expect(done.answer).toBeUndefined();
    }
  });

  it("does not complete a turn that was never submitted", () => {
    expect(run(record(), { type: "answered", answer: "x" }).state).toBe("starting");
    const waiting = run(record(), { type: "needs_user", summary: "trust" });
    expect(run(waiting, { type: "answered", answer: "x" }).state).toBe("needs_user");
  });

  it("completes from submitted and from needs_user after submission", () => {
    expect(run(record({ state: "submitted" }), { type: "answered", answer: "x" }).state).toBe("completed");
    const waiting = run(record({ state: "running" }), { type: "needs_user", summary: "rm" });
    expect(run(waiting, { type: "answered", answer: "x" }).state).toBe("completed");
  });

  it("never turns a cancel, an exit, a kill or a usage limit into completion", () => {
    const cancelling = run(record({ state: "running" }), { type: "cancel_requested" });
    expect(run(cancelling, { type: "answered", answer: "late" }).state).toBe("cancelled");
    expect(run(cancelling, { type: "failed", reason: "process_exited(0)" }).state).toBe("cancelled");
    expect(run(cancelling, { type: "cancelled" }).state).toBe("cancelled");
    for (const reason of ["process_exited(0)", "process_killed", "limit_exceeded"]) {
      const failed = run(record({ state: "running" }), { type: "failed", reason }, { type: "answered", answer: "x" });
      expect(failed).toMatchObject({ state: "failed", reason });
      expect(failed.answer).toBeUndefined();
    }
  });

  it("ignores an unrequested cancellation and a working signal does not leave idle states", () => {
    expect(run(record({ state: "running" }), { type: "cancelled" }).state).toBe("running");
    expect(run(record({ state: "starting" }), { type: "working" }).state).toBe("starting");
  });

  it("fails immediately when the first message is not delivered", () => {
    const failed = run(record(), { type: "failed", reason: "delivery_failed: not ready" });
    expect(failed).toMatchObject({ state: "failed", reason: "delivery_failed: not ready", seq: 1 });
  });

  it("round trips needs_user from every live state and counts each new wait once", () => {
    for (const state of ["starting", "submitted", "running"] as const) {
      const waiting = run(record({ state }), { type: "needs_user", summary: "a" }, { type: "needs_user", summary: "b" });
      expect(waiting).toMatchObject({ state: "needs_user", resumeState: state, attention: "b", seq: 1 });
      const resumed = run(waiting, { type: "resumed" });
      expect(resumed.state).toBe(state === "starting" ? "starting" : "running");
      expect(resumed.attention).toBeUndefined();
      expect(run(resumed, { type: "needs_user", summary: "c" }).seq).toBe(2);
    }
    const held = run(record(), { type: "needs_user", summary: "a" }, { type: "submitted" }, { type: "resumed" });
    expect(held.state).toBe("running");
  });

  it("keeps cancelling until confirmed and ignores approvals while cancelling", () => {
    for (const state of ["starting", "submitted", "running", "needs_user"] as const) {
      const cancelling = run(record({ state }), { type: "cancel_requested" });
      expect(cancelling.state).toBe("cancelling");
      expect(cancelling.seq).toBe(0);
      expect(run(cancelling, { type: "needs_user", summary: "x" }).state).toBe("cancelling");
      expect(run(cancelling, { type: "working" }).state).toBe("cancelling");
      expect(run(cancelling, { type: "cancelled" })).toMatchObject({ state: "cancelled", seq: 1 });
    }
  });

  it("can end as unknown from any live state", () => {
    for (const state of ACTIVE) {
      const unknown = run(record({ state }), { type: "unknown", reason: "restart" });
      expect(unknown).toMatchObject({ state: "unknown", reason: "restart", seq: 1 });
    }
  });

  it("freezes settled states except for the user intervention mark and a late session id", () => {
    for (const state of ["completed", "failed", "cancelled", "unknown"] as const) {
      const settled = record({ state, seq: 1 });
      const after = run(
        settled,
        { type: "working" },
        { type: "needs_user", summary: "x" },
        { type: "answered", answer: "new" },
        { type: "failed", reason: "x" },
        { type: "cancel_requested" },
      );
      expect(after).toEqual(settled);
      expect(run(settled, { type: "user_message" })).toMatchObject({ state, userIntervened: true, seq: 1 });
      expect(run(settled, { type: "session", sessionId: "late" }).sessionId).toBe("late");
      expect(isDelegationSettled(state)).toBe(true);
    }
    for (const state of ACTIVE) expect(isDelegationSettled(state)).toBe(false);
  });
});

describe("what an unfinished worker leaves", () => {
  const remains = {
    answer: "중간",
    truncated: true,
    answerFile: "/data/a.md",
    changedFiles: ["a.ts"],
    snapshot: "snap",
  };
  const left = {
    answer: "중간",
    answerPartial: true,
    answerTruncated: true,
    answerFile: "/data/a.md",
    changedFiles: ["a.ts"],
    snapshot: "snap",
  };

  it("keeps the state and the reason and marks the answer as unfinished", () => {
    const running = record({ state: "running", access: "write" });
    const cancelling = run(running, { type: "cancel_requested" });
    expect(run(running, { type: "failed", reason: "limit_exceeded", remains })).toMatchObject({
      state: "failed",
      reason: "limit_exceeded",
      ...left,
    });
    expect(run(running, { type: "unknown", reason: "restart", remains })).toMatchObject({ state: "unknown", ...left });
    expect(run(cancelling, { type: "cancelled", remains })).toMatchObject({ state: "cancelled", ...left });
    expect(run(cancelling, { type: "failed", reason: "x", remains })).toMatchObject({ state: "cancelled", ...left });
    expect(run(cancelling, { type: "stop_unconfirmed", reason: "x", remains })).toMatchObject({
      state: "unknown",
      unconfirmed: true,
      ...left,
    });
  });

  it("keeps the changes but no answer when there is no text", () => {
    const failed = run(record({ state: "running" }), {
      type: "failed",
      reason: "x",
      remains: { answer: " \n", truncated: true, answerFile: "f", snapshotError: "too large" },
    });
    expect(failed).toMatchObject({ state: "failed", snapshotError: "too large" });
    for (const key of ["answer", "answerPartial", "answerTruncated", "answerFile"]) expect(failed).not.toHaveProperty(key);
  });

  it("never changes a settled record", () => {
    for (const state of ["completed", "failed", "cancelled", "unknown"] as const) {
      const settled = record({ state, seq: 1, answer: "결과" });
      expect(run(settled, { type: "failed", reason: "x", remains })).toBe(settled);
      expect(run(settled, { type: "cancelled", remains })).toBe(settled);
      expect(run(settled, { type: "unknown", reason: "x", remains })).toBe(settled);
    }
  });

  it("tells an unfinished answer from a finished one and from none", () => {
    const partial = delegationView(record({ state: "failed", answer: "중간", answerPartial: true }), 1);
    expect(partial).toMatchObject({ answer: "중간", answerPartial: true });
    expect(partial.note).toContain(DELEGATION_PARTIAL_NOTE);
    for (const state of ["failed", "cancelled", "unknown"] as const)
      expect(delegationView(record({ state }), 1).note).toContain(DELEGATION_NO_ANSWER_NOTE);
    for (const patch of [{ state: "completed", answer: "결과" }, { state: "running" }] as const) {
      const view = delegationView(record(patch), 1);
      expect(view).not.toHaveProperty("answerPartial");
      expect(view.note).toBeUndefined();
    }
  });

  it("reads the mark back and still reads records from before it", () => {
    const marked = record({ state: "failed", answer: "중간", answerPartial: true, userCancelled: true, seq: 1 });
    expect(parseDelegationRecord(JSON.parse(JSON.stringify(marked)))).toEqual(marked);
    const old = record({ state: "failed", reason: "limit_exceeded", seq: 1 });
    expect(parseDelegationRecord(JSON.parse(JSON.stringify(old)))).toEqual(old);
    expect(parseDelegationRecord({ ...old, answerPartial: "yes", userCancelled: 1 })).toEqual(old);
  });

  it("tells an answer that could not be read from none", () => {
    const unread = run(record({ state: "running" }), { type: "failed", reason: "x", remains: { unread: true } });
    expect(unread).toMatchObject({ state: "failed", answerUnread: true });
    expect(delegationView(unread, 1).note).toContain(DELEGATION_UNREAD_NOTE);
    expect(delegationView(unread, 1).note).not.toContain(DELEGATION_NO_ANSWER_NOTE);
    expect(parseDelegationRecord(JSON.parse(JSON.stringify(unread)))).toEqual(unread);
    const read = run(record({ state: "running" }), { type: "failed", reason: "x", remains: { answer: "a", unread: true } });
    expect(read).not.toHaveProperty("answerUnread");
  });

  it("keeps an outcome that is being recorded until the delegation settles", () => {
    const ending = { type: "failed", reason: "limit_exceeded", notice: "한도", turns: 1 } as const;
    const open = record({ state: "running", ending });
    expect(parseDelegationRecord(JSON.parse(JSON.stringify(open)))).toEqual(open);
    expect(delegationView(open, 1)).not.toHaveProperty("ending");
    expect(run(open, { type: "failed", reason: "limit_exceeded" })).not.toHaveProperty("ending");
    expect(parseDelegationRecord({ ...open, state: "failed" })).not.toHaveProperty("ending");
    for (const broken of [
      "failed",
      { type: "completed", reason: "x" },
      { type: "failed" },
      { type: "unknown", reason: 3 },
      [],
      null,
    ])
      expect(parseDelegationRecord({ ...open, ending: broken })).toEqual(record({ state: "running" }));
    expect(parseDelegationRecord({ ...open, ending: { type: "cancelled", notice: 1, turns: -1, afterFailure: "x" } })?.ending).toEqual({
      type: "cancelled",
    });
  });

  it("says and reports that the user stopped the worker", () => {
    const stopped = run(record({ state: "running" }), { type: "cancel_requested", byUser: true }, { type: "cancelled" });
    expect(stopped).toMatchObject({ state: "cancelled", userCancelled: true });
    expect(delegationView(stopped, 1).note).toContain(DELEGATION_USER_CANCELLED_NOTE);
    expect(unreceivedDelegations([stopped], "conductor")).toEqual([stopped]);
    expect(unreceivedDelegations([{ ...stopped, reportedSeq: stopped.seq }], "conductor")).toEqual([]);
    const asked = run(record({ state: "running" }), { type: "cancel_requested" }, { type: "cancel_requested", byUser: true });
    expect(asked.userCancelled).toBeUndefined();
  });
});

describe("delegation limits and text", () => {
  const running = (count: number, conductor: string): DelegationRecord[] =>
    Array.from({ length: count }, (_, index) =>
      record({ id: `${conductor}-${index}`, conductorSessionId: conductor, state: ACTIVE[index % ACTIVE.length]! }),
    );

  it("allows below the per-conductor limit and refuses at and above it", () => {
    expect(delegationLimitFault(running(2, "a"), "a")).toBeNull();
    expect(delegationLimitFault(running(3, "a"), "a")).toBe("conductor_limit");
    expect(delegationLimitFault(running(4, "a"), "a")).toBe("conductor_limit");
    expect(delegationLimitFault(running(3, "a"), "b")).toBeNull();
  });

  it("allows below the total limit and refuses at and above it", () => {
    const fill = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        record({ id: `x${index}`, conductorSessionId: `other-${index}`, state: "running" }),
      );
    expect(delegationLimitFault(fill(11), "a")).toBeNull();
    expect(delegationLimitFault(fill(12), "a")).toBe("total_limit");
    expect(delegationLimitFault(fill(13), "a")).toBe("total_limit");
  });

  it("does not count settled delegations", () => {
    const settled = running(5, "a").map((entry) => ({ ...entry, state: "completed" as const }));
    expect(delegationLimitFault(settled, "a")).toBeNull();
  });

  it("cuts answers on a character boundary below, at and above 16000 bytes", () => {
    const limit = DELEGATION_LIMITS.answerBytes;
    expect(truncateAnswer("a".repeat(limit - 1))).toEqual({ text: "a".repeat(limit - 1), truncated: false });
    expect(truncateAnswer("a".repeat(limit))).toEqual({ text: "a".repeat(limit), truncated: false });
    expect(truncateAnswer("a".repeat(limit + 1))).toEqual({ text: "a".repeat(limit), truncated: true });
    const korean = truncateAnswer("가".repeat(6000));
    expect(korean.truncated).toBe(true);
    expect(korean.text).toBe("가".repeat(5333));
    const emoji = truncateAnswer(`${"a".repeat(limit - 2)}😀b`);
    expect(emoji).toEqual({ text: "a".repeat(limit - 2), truncated: true });
    expect(truncateAnswer("가나", 6)).toEqual({ text: "가나", truncated: false });
  });
});

describe("delegation permissions", () => {
  it("always states the permission flags explicitly", () => {
    expect(delegationPermission("claude", "read")?.args).toEqual([
      "--no-chrome",
      "--disallowedTools",
      "Edit",
      "Write",
      "NotebookEdit",
      "EnterWorktree",
    ]);
    expect(delegationPermission("claude", "write")?.args).toEqual(["--no-chrome"]);
    expect(delegationPermission("codex", "read")?.args.slice(0, 2)).toEqual(["-s", "read-only"]);
    expect(delegationPermission("codex", "read")?.args).not.toContain("-a");
    expect(delegationPermission("codex", "write")?.args).toEqual(["-c", "check_for_update_on_startup=false"]);
    expect(delegationPermission("codex", "read")?.args).toContain("check_for_update_on_startup=false");
    expect(delegationPermission("antigravity", "read")?.rejectToolKinds).toEqual(["edit", "delete", "move"]);
    expect(delegationPermission("omp", "read")?.args).toEqual([]);
  });

  it("starts a worker with the defaults of a new session", () => {
    expect(delegatedLaunch("claude", { model: "opus", effort: "high", permissionMode: "bypassPermissions" })).toEqual({
      model: "opus",
      effort: "high",
      permissionMode: "bypassPermissions",
    });
    expect(delegatedLaunch("omp", { permissionMode: "yolo" }, "fake/other")).toEqual({
      model: "fake/other",
      permissionMode: "yolo",
    });
    expect(delegatedLaunch("codex", { effort: "low" }, "gpt", "xhigh")).toEqual({ model: "gpt", effort: "xhigh" });
    expect(delegatedLaunch("codex", undefined)).toBeUndefined();
    expect(delegatedLaunch("claude", { permissionMode: "nonsense" }, "opus")).toEqual({ model: "opus" });
  });

  it("does not start a worker in plan mode", () => {
    expect(delegatedLaunch("claude", { permissionMode: "plan" })).toEqual({ permissionMode: "acceptEdits" });
    expect(delegatedLaunch("antigravity", { permissionMode: "plan" })).toEqual({ permissionMode: "accept-edits" });
  });

  it("recognises only the message that wakes a conductor", () => {
    const wake = "[Themis] 맡긴 위임이 끝났습니다: dlg-1 (completed), dlg-2 (failed). wait 도구로 결과를 받으세요.";
    expect(isDelegationWakeText(wake)).toBe(true);
    expect(isDelegationWakeText(`${wake}\n`)).toBe(true);
    expect(isDelegationWakeText(wake.replace("Themis", "Peacock"))).toBe(true);
    expect(isDelegationWakeText("[Themis] Delegations finished: dlg-1 (completed). Collect the results with the wait tool.")).toBe(true);
    expect(isDelegationWakeText(`${wake} 이거 안 뜨게 할 수 있나?`)).toBe(false);
    expect(isDelegationWakeText(`이거 뭐야\n${wake}`)).toBe(false);
  });

  it("does not support gjc or a shell", () => {
    expect(delegationPermission("gjc", "read")).toBeUndefined();
    expect(delegationPermission("shell", "write")).toBeUndefined();
  });
});

describe("delegation store", () => {
  it("round trips records", () => {
    const records = [
      record({ state: "completed", answer: "a", answerTruncated: true, changedFiles: ["a"], seq: 1 }),
      record({ id: "dlg-2", state: "needs_user", resumeState: "running", attention: "x", sessionId: "s" }),
    ];
    expect(parseDelegationStore(serializeDelegationStore(records, ["boss"], ["w"], ["halted"]))).toEqual({
      records,
      wakeOff: ["boss"],
      workers: ["w"],
      interrupted: ["halted"],
      dropped: 0,
      corrupt: false,
    });
  });

  it("round trips the wake claim", () => {
    const records = [record({ state: "completed", seq: 1, wake: "sending", wakeAttempts: 1 })];
    expect(parseDelegationStore(serializeDelegationStore(records)).records).toEqual(records);
  });

  it("drops damaged entries without losing the rest", () => {
    const good = record();
    const raw = JSON.stringify({
      delegations: [null, { id: "x" }, good, { ...good, id: "bad", state: "done" }, good],
    });
    const parsed = parseDelegationStore(raw);
    expect(parsed.records).toEqual([good]);
    expect(parsed.dropped).toBe(4);
    expect(parsed.corrupt).toBe(false);
  });

  it("reports an unreadable file as corrupt", () => {
    for (const raw of ["{", "[]", "{\"delegations\":1}", "null"])
      expect(parseDelegationStore(raw)).toEqual({
        records: [],
        wakeOff: [],
        workers: [],
        interrupted: [],
        dropped: 0,
        corrupt: true,
      });
  });

  it("shows idle time only while unsettled and states the write and unknown notes", () => {
    const view = delegationView(record({ state: "running", activityAt: 1000, access: "write" }), 6500);
    expect(view.idleSeconds).toBe(5);
    expect(view.note).toContain("부모의 미커밋 변경은 포함되지 않음");
    const unknown = delegationView(record({ state: "unknown" }), 6500);
    expect(unknown.idleSeconds).toBeUndefined();
    expect(unknown.note).toContain("자동으로 다시 맡기지 말고");
  });
});

describe("wake", () => {
  const done = (patch: Partial<DelegationRecord> = {}) => record({ state: "completed", seq: 1, ...patch });

  it("counts finished, failed and unknown results that wait has not delivered", () => {
    const records = [
      done({ id: "dlg-a" }),
      done({ id: "dlg-b", state: "failed" }),
      done({ id: "dlg-c", state: "unknown" }),
      done({ id: "dlg-d", state: "cancelled" }),
      done({ id: "dlg-e", state: "needs_user" }),
      done({ id: "dlg-f", reportedSeq: 1 }),
      done({ id: "dlg-g", conductorSessionId: "someone" }),
      done({ id: "dlg-h", wake: "sent" }),
    ];
    expect(unreceivedDelegations(records, "conductor").map((entry) => entry.id)).toEqual([
      "dlg-a",
      "dlg-b",
      "dlg-c",
      "dlg-h",
    ]);
    expect(wakeCandidates(records, "conductor").map((entry) => entry.id)).toEqual(["dlg-a", "dlg-b", "dlg-c"]);
  });

  it("gives up after the second certain failure and at once on an unclear outcome", () => {
    const once = markDelegationWake(done({ wake: "sending" }), "failed");
    expect(once).toMatchObject({ wakeAttempts: 1 });
    expect(once.wake).toBeUndefined();
    expect(markDelegationWake(once, "failed")).toMatchObject({ wake: "failed", wakeAttempts: 2 });
    expect(markDelegationWake(done({ wake: "sending" }), "uncertain").wake).toBe("uncertain");
    expect(markDelegationWake(done({ wake: "sending" }), "deferred").wake).toBeUndefined();
  });

  it("names only ids it made and their states", () => {
    expect(
      wakeList([
        done({ id: "dlg-a", title: "evil", answer: "evil" }),
        done({ id: "evil\nrm -rf", state: "failed" }),
        done({ id: "dlg-b", state: "unknown", reason: "evil" }),
      ]),
    ).toBe("dlg-a (completed), dlg-b (unknown)");
  });
});

describe("pruning", () => {
  const done = (id: string, settledAt: number, patch: Partial<DelegationRecord> = {}) =>
    record({ id, state: "completed", settledAt, seq: 1, ...patch });
  const gone = (records: DelegationRecord[], limit: number) =>
    prunableDelegations(records, limit).map((entry) => entry.id);

  it("drops the oldest by settle time whatever the list order", () => {
    const records = [done("mid", 20), done("new", 30), done("old", 10)];
    expect(gone(records, 2)).toEqual(["old"]);
    expect(gone([...records].reverse(), 2)).toEqual(["old"]);
    expect(gone(records, 1)).toEqual(["mid", "old"]);
    expect(records.map((entry) => entry.id)).toEqual(["mid", "new", "old"]);
  });

  it("keeps the later entry when settle times tie", () => {
    expect(gone([done("first", 5), done("second", 5), done("third", 5)], 1)).toEqual(["second", "first"]);
  });

  it("drops nothing below or at the limit and one above it", () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => done(`d${index}`, index));
    expect(gone(many(49), 50)).toEqual([]);
    expect(gone(many(50), 50)).toEqual([]);
    expect(gone(many(51), 50)).toEqual(["d0"]);
    expect(prunableDelegations(many(51))).toHaveLength(1);
  });

  it("drops marked records at once but never one a running delegation builds on", () => {
    const records = [
      done("a", 1, { purge: true }),
      done("b", 2, { purge: true }),
      record({ id: "run", state: "running", base: "a" }),
    ];
    expect(gone(records, 50)).toEqual(["b"]);
    expect(gone(records.slice(0, 2), 50)).toEqual(["b", "a"]);
  });

  it("shows the snapshot and how to read it", () => {
    const view = delegationView(done("d", 1, { access: "write", baseCommit: "aaa", snapshot: "bbb" }), 5);
    expect(view).toMatchObject({ snapshot: "bbb", snapshotDiff: "git diff aaa..bbb" });
    expect(delegationView(done("d", 1, { snapshot: "bbb" }), 5).snapshotDiff).toBeUndefined();
  });
});

describe("turn answer", () => {
  const message = (role: "user" | "assistant", content: string): TranscriptItem => ({
    id: content,
    kind: "message",
    sessionId: "s",
    role,
    content,
    createdAt: "",
  });
  const tool = (): TranscriptItem => ({
    id: "t",
    kind: "tool",
    sessionId: "s",
    name: "read",
    description: "",
    status: "completed",
    createdAt: "",
  }) as TranscriptItem;

  it("takes the closing text after the last tool call", () => {
    expect(
      turnAnswer([message("user", "q"), message("assistant", "살펴볼게요"), tool(), message("assistant", "A"), message("assistant", "B")]),
    ).toEqual({ text: "A\n\nB", closed: true, userMessages: 1 });
  });

  it("is not closed while the turn ends in a tool call", () => {
    expect(turnAnswer([message("user", "q"), message("assistant", "중간"), tool()])).toEqual({
      text: "중간",
      closed: false,
      userMessages: 1,
    });
  });

  it("does not reuse an earlier turn unless asked to", () => {
    const items = [message("user", "q"), message("assistant", "첫 답"), message("user", "또")];
    expect(turnAnswer(items).text).toBe("");
    expect(turnAnswer(items, { earlierTurns: true })).toEqual({ text: "첫 답", closed: true, userMessages: 2 });
  });

  it("is empty for an empty transcript", () => {
    expect(turnAnswer([], { earlierTurns: true })).toEqual({ text: "", closed: false, userMessages: 0 });
  });
});

describe("partial answer", () => {
  const message = (role: "user" | "assistant", content: string): TranscriptItem => ({
    id: content,
    kind: "message",
    sessionId: "s",
    role,
    content,
    createdAt: "",
  });

  it("joins what the assistant said, in order, without tools, thoughts, notices or the task", () => {
    const other = (kind: string): TranscriptItem =>
      ({ id: kind, kind, sessionId: "s", title: kind, content: kind, summary: kind, createdAt: "" }) as unknown as TranscriptItem;
    expect(
      partialAnswer([
        message("user", "맡긴 일"),
        message("assistant", "A"),
        other("thought"),
        other("tool"),
        message("assistant", "  "),
        other("notice"),
        message("assistant", "B"),
      ]),
    ).toBe("A\n\nB");
    expect(partialAnswer([message("user", "맡긴 일"), other("notice")])).toBe("");
  });

  it("leaves out the agent's own notice, also when the notice was cut to 300 characters", () => {
    expect(partialAnswer([message("assistant", "A"), message("assistant", " 한도 초과\n")], "한도 초과")).toBe("A");
    const long = "e".repeat(400);
    expect(partialAnswer([message("assistant", long)], long.slice(0, 300))).toBe("");
    expect(partialAnswer([message("assistant", "한도 초과라서 줄였습니다")], "한도 초과")).toBe("한도 초과라서 줄였습니다");
  });
});

describe("a stop that is not confirmed", () => {
  const stuck = (patch: Partial<DelegationRecord> = {}) =>
    record({ state: "unknown", unconfirmed: true, settledAt: 5, ...patch });

  it("turns a cancel into unknown and holds the slot until the stop is confirmed", () => {
    const cancelling = run(record({ state: "running" }), { type: "cancel_requested" });
    const held = run(cancelling, { type: "stop_unconfirmed", reason: "no answer" });
    expect(held).toMatchObject({ state: "unknown", unconfirmed: true, reason: "no answer" });
    expect(holdsDelegationSlot(held)).toBe(true);
    const released = run(held, { type: "stop_confirmed" });
    expect(released.state).toBe("unknown");
    expect(released.unconfirmed).toBeUndefined();
    expect(holdsDelegationSlot(released)).toBe(false);
  });

  it("leaves a finished result alone when the stop is reported after it", () => {
    for (const state of ["completed", "failed"] as const) {
      const done = record({ state });
      expect(run(done, { type: "stop_unconfirmed", reason: "x" })).toBe(done);
      expect(run(done, { type: "stop_confirmed" })).toBe(done);
    }
    const cancelled = run(record({ state: "cancelled", seq: 1 }), { type: "stop_unconfirmed", reason: "x" });
    expect(cancelled).toMatchObject({ state: "unknown", unconfirmed: true, reason: "x", seq: 1 });
  });

  it("does not hold a place again that was already freed", () => {
    const freed = run(stuck({ seq: 1 }), { type: "stop_confirmed" });
    expect(run(freed, { type: "stop_unconfirmed", reason: "late" })).toBe(freed);
  });

  it("counts toward the limit up to exactly the number allowed", () => {
    const some = (count: number) => Array.from({ length: count }, (_value, index) => stuck({ id: `dlg-${index}` }));
    const limit = DELEGATION_LIMITS.perConductor;
    expect(delegationLimitFault(some(limit - 1), "conductor")).toBeNull();
    expect(delegationLimitFault(some(limit), "conductor")).toBe("conductor_limit");
    expect(delegationLimitFault(some(limit + 1), "conductor")).toBe("conductor_limit");
  });

  it("is never pruned or purged, and survives a restart", () => {
    const older = record({ id: "dlg-old", state: "completed", settledAt: 1 });
    expect(prunableDelegations([stuck({ purge: true }), older], 0).map((entry) => entry.id)).toEqual(["dlg-old"]);
    const parsed = parseDelegationStore(serializeDelegationStore([stuck(), older]));
    expect(parsed.records[0]).toMatchObject({ unconfirmed: true });
    const impossible = parseDelegationStore(serializeDelegationStore([record({ state: "completed", unconfirmed: true })]));
    expect(impossible.records[0]!.unconfirmed).toBeUndefined();
  });
});

describe("a worker the user stopped", () => {
  const stop = { type: "needs_user", summary: "stopped", stopped: true } as const;

  it("marks the need as a stop and reports it even when approval was already being asked for", () => {
    const asked = run(record({ state: "running" }), { type: "needs_user", summary: "approve" });
    const stopped = run(asked, stop);
    expect(stopped).toMatchObject({ state: "needs_user", stopped: true, attention: "stopped", seq: asked.seq + 1 });
    expect(run(stopped, stop).seq).toBe(stopped.seq);
    expect(run(stopped, { type: "needs_user", summary: "approve" })).toMatchObject({ stopped: true, attention: "stopped" });
  });

  it("drops the mark when the worker is resumed, cancelled or settled", () => {
    const stopped = run(record({ state: "running" }), stop);
    expect(run(stopped, { type: "resumed" }).stopped).toBeUndefined();
    expect(run(stopped, { type: "cancel_requested" }).stopped).toBeUndefined();
    expect(run(stopped, { type: "failed", reason: "x" }).stopped).toBeUndefined();
  });

  it("keeps the mark across a restart only while it needs the user", () => {
    const stopped = run(record({ state: "running" }), stop);
    expect(parseDelegationStore(serializeDelegationStore([stopped])).records[0]!.stopped).toBe(true);
    const impossible = serializeDelegationStore([record({ state: "completed", stopped: true })]);
    expect(parseDelegationStore(impossible).records[0]!.stopped).toBeUndefined();
  });
});

describe("a failure whose worker may still be running", () => {
  const afterFailure = { type: "stop_unconfirmed", reason: "no answer", afterFailure: true } as const;

  it("stays failed and holds its place until the stop is confirmed", () => {
    const failed = run(record({ state: "running" }), { type: "failed", reason: "delivery_failed: x" });
    const held = run(failed, afterFailure);
    expect(held).toMatchObject({ state: "failed", unconfirmed: true, reason: "delivery_failed: x. no answer" });
    expect(held.seq).toBe(failed.seq);
    expect(holdsDelegationSlot(held)).toBe(true);
    expect(run(held, afterFailure)).toBe(held);
    expect(run(held, { type: "stop_confirmed" }).unconfirmed).toBeUndefined();
    expect(parseDelegationStore(serializeDelegationStore([held])).records[0]!.unconfirmed).toBe(true);
  });

  it("leaves a completed result alone", () => {
    const done = record({ state: "completed" });
    expect(run(done, afterFailure)).toBe(done);
  });
});

describe("codex permissions", () => {
  it("keeps the person as the reviewer of read approvals", () => {
    expect(delegationPermission("codex", "read")!.args.join(" ")).toContain('-c approvals_reviewer="user"');
  });
});

describe("changed files in a view", () => {
  const files = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`);

  it("lists everything up to thirty and counts the rest above it", () => {
    const small = delegationView(record({ changedFiles: files(30) }), 1);
    expect(small.changedFiles).toEqual(files(30));
    expect(small.changedFileCount).toBeUndefined();
    const big = delegationView(record({ changedFiles: files(31) }), 1);
    expect(big.changedFiles).toEqual(files(30));
    expect(big.changedFileCount).toBe(31);
  });
});

describe("worker reclamation policy", () => {
  const done = (patch: Partial<DelegationRecord> = {}) =>
    record({ state: "completed", seq: 2, reportedSeq: 2, ...patch });

  it("counts a result as acknowledged only once it is settled, confirmed and received", () => {
    expect(isDelegationAcknowledged(done())).toBe(true);
    expect(isDelegationAcknowledged(done({ reportedSeq: 1 }))).toBe(false);
    expect(isDelegationAcknowledged(record({ state: "failed", seq: 2 }))).toBe(true);
    expect(isDelegationAcknowledged(record({ state: "cancelled", seq: 2 }))).toBe(true);
    expect(isDelegationAcknowledged(record({ state: "failed", unconfirmed: true }))).toBe(false);
    expect(isDelegationAcknowledged(done({ state: "unknown" }))).toBe(false);
    expect(isDelegationAcknowledged(done({ state: "running" }))).toBe(false);
  });

  it("calls a worker resting only when it left nothing to look after", () => {
    expect(isDelegationResting(done())).toBe(true);
    expect(isDelegationResting(done({ userIntervened: true }))).toBe(false);
    expect(isDelegationResting(done({ access: "write" }))).toBe(false);
    expect(isDelegationResting(done({ access: "write", changedFiles: [] }))).toBe(true);
    expect(isDelegationResting(done({ access: "write", changedFiles: ["a"] }))).toBe(false);
    expect(isDelegationResting(done({ access: "write", changedFiles: ["a"], worktreeGone: true }))).toBe(true);
    expect(isDelegationResting(done({ state: "cancelled" }))).toBe(true);
    expect(isDelegationResting(done({ state: "cancelled", access: "write", changedFiles: [] }))).toBe(false);
    expect(isDelegationResting(done({ state: "failed" }))).toBe(false);
  });

  it("sees a base as referenced while the follow-up is unfinished or unresolved", () => {
    const follower = (patch: Partial<DelegationRecord>) => [record({ id: "dlg-2", base: "dlg-1", ...patch })];
    expect(hasLiveBaseReference(follower({ state: "running" }), "dlg-1")).toBe(true);
    expect(hasLiveBaseReference(follower({ state: "unknown" }), "dlg-1")).toBe(true);
    expect(hasLiveBaseReference(follower({ state: "failed", unconfirmed: true }), "dlg-1")).toBe(true);
    expect(hasLiveBaseReference(follower({ state: "completed" }), "dlg-1")).toBe(false);
    expect(hasLiveBaseReference(follower({ state: "running" }), "dlg-9")).toBe(false);
  });

  it("keeps the reclamation marks across a restart and ignores malformed ones", () => {
    const marked = done({ releasedAt: 5, sessionGone: true, worktreeGone: true });
    expect(parseDelegationStore(serializeDelegationStore([marked])).records[0]).toEqual(marked);
    const broken = { ...done(), releasedAt: "5", sessionGone: 1, worktreeGone: "yes" };
    const parsed = parseDelegationStore(JSON.stringify({ delegations: [broken] })).records[0]!;
    expect(parsed).toEqual(done());
  });
});
