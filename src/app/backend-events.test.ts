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
