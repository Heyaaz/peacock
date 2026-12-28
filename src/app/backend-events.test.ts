import { describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../shared/agent-contract";
import { createBackendEventHandler } from "./backend-events";
import type { BackendEventContext } from "./backend-events";

function handlerWith(onTurnCompleted: (sessionId: string) => void) {
  const context = new Proxy(
    { setSessions: vi.fn(), onTurnCompleted },
    { get: (target, key) => (target as Record<string | symbol, unknown>)[key] ?? vi.fn() },
  ) as unknown as BackendEventContext;
  return createBackendEventHandler(context);
}

describe("turn completion", () => {
  it("is announced only for activity that reports a normal finish", () => {
    const completed = vi.fn();
    const handle = handlerWith(completed);
    for (const category of ["failed", "permission", "message", "recovered"] as const)
      handle({ type: "session.activity", sessionId: "s1", title: "t", unread: true, category });
    expect(completed).not.toHaveBeenCalled();
    handle({ type: "session.activity", sessionId: "s1", title: "t", unread: true, category: "completed" });
    expect(completed).toHaveBeenCalledWith("s1");
  });
});

describe("transcript.removed", () => {
  it("drops only the row it names", () => {
    const recap: TranscriptItem = {
      id: "s1:ui:notice-1",
      kind: "notice",
      sessionId: "s1",
      title: "While you were away",
      content: "recap",
      tone: "neutral",
      createdAt: "12:00",
    };
    const kept: TranscriptItem = { ...recap, id: "s1:ui:notice-2", title: "keep" };
    let transcripts: Record<string, TranscriptItem[]> = { s1: [recap, kept] };
    const context = new Proxy(
      {
        setTranscripts: (update: (current: Record<string, TranscriptItem[]>) => Record<string, TranscriptItem[]>) => {
          transcripts = update(transcripts);
        },
        tracksTranscriptSession: () => true,
        noteTranscriptEvent: vi.fn(),
      },
      { get: (target, key) => (target as Record<string | symbol, unknown>)[key] ?? vi.fn() },
    ) as unknown as BackendEventContext;
    createBackendEventHandler(context)({ type: "transcript.removed", sessionId: "s1", itemId: recap.id });
    expect(transcripts.s1!.map((item) => item.id)).toEqual([kept.id]);
  });
});

describe("batched transcript updates", () => {
  it("skips delivery revision and request summary updates for non-user appended and updated items", () => {
    const assistant: TranscriptItem = {
      id: "s1:a1",
      kind: "message",
      sessionId: "s1",
      role: "assistant",
      content: "hello",
      createdAt: "12:00",
      streaming: false,
    };
    const user: TranscriptItem = {
      id: "s1:u1",
      kind: "message",
      sessionId: "s1",
      role: "user",
      content: "prompt",
      createdAt: "12:00",
      streaming: false,
    };
    const setMessageDeliveryRevision = vi.fn();
    const updateRequestSummaries = vi.fn();
    const observeUserEvent = vi.fn();
    const observeTranscript = vi.fn();
    let transcripts: Record<string, TranscriptItem[]> = { s1: [] };
    const setTranscripts = vi.fn(
      (update: (current: Record<string, TranscriptItem[]>) => Record<string, TranscriptItem[]>) => {
        transcripts = update(transcripts);
      },
    );
    const context = {
      setConnection: vi.fn(),
      setSessions: vi.fn(),
      setTranscripts,
      setCommands: vi.fn(),
      setConfigOptions: vi.fn(),
      setMessageDeliveryRevision,
      messageDeliveryTrackerRef: { current: { observeUserEvent, observeTranscript } },
      transcriptsRef: { current: transcripts },
      transcriptPageStatesRef: { current: {} },
      transcriptRevisionsRef: { current: new Map<string, string>() },
      selectedIdRef: { current: "s1" },
      observeSessionRun: vi.fn(),
      forgetSession: vi.fn(),
      tracksTranscriptSession: () => true,
      noteTranscriptEvent: vi.fn(),
      updateRequestSummaries,
      mergeLiveTranscriptItems: (_sessionId: string, current: TranscriptItem[], incoming: readonly TranscriptItem[]) => [
        ...current,
        ...incoming,
      ],
      refreshTranscript: vi.fn(),
    } as unknown as BackendEventContext;

    const handle = createBackendEventHandler(context);
    handle({ type: "transcript.appended", item: assistant });
    expect(setTranscripts).toHaveBeenCalledTimes(1);
    expect(setMessageDeliveryRevision).not.toHaveBeenCalled();
    expect(updateRequestSummaries).not.toHaveBeenCalled();
    expect(observeUserEvent).not.toHaveBeenCalled();

    handle({ type: "message.updated", message: { ...assistant, content: "updated" } });
    expect(setMessageDeliveryRevision).not.toHaveBeenCalled();
    expect(updateRequestSummaries).not.toHaveBeenCalled();

    handle({ type: "transcript.appended", item: user });
    expect(setMessageDeliveryRevision).toHaveBeenCalledTimes(1);
    expect(updateRequestSummaries).toHaveBeenCalledWith("s1", [user]);
    expect(observeUserEvent).toHaveBeenCalledTimes(1);

    handle({
      type: "transcript.synced",
      sessionId: "s1",
      items: [assistant, { ...assistant, id: "s1:a2", content: "two" }],
    });
    expect(observeTranscript).not.toHaveBeenCalled();
    expect(setMessageDeliveryRevision).toHaveBeenCalledTimes(1);
    expect(updateRequestSummaries).toHaveBeenCalledTimes(1);

    handle({
      type: "transcript.synced",
      sessionId: "s1",
      items: [user, { ...assistant, id: "s1:a3", content: "three" }],
    });
    expect(observeTranscript).toHaveBeenCalledTimes(1);
    expect(setMessageDeliveryRevision).toHaveBeenCalledTimes(2);
    expect(updateRequestSummaries).toHaveBeenCalledTimes(2);
    expect(updateRequestSummaries).toHaveBeenLastCalledWith("s1", [user]);
  });
});
