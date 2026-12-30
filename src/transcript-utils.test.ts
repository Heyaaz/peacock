import { localFilesBlock } from "../shared/attachment-text";
import v8 from "node:v8";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "./backend/types";
import {
  applyTranscriptRead,
  cacheTranscript,
  appendProgressBlock,
  copyableMessageText,
  foldCoversBlock,
  currentTurnWork,
  elapsedTurnMs,
  gajaeEmoticonFor,
  GAJAE_PROGRESS_ROW_HEIGHT,
  groupTranscriptItems,
  initialSessionId,
  selectionAfterFirstList,
  isNearTranscriptBottom,
  progressBlockId,
  resolveTurnProgress,
  transcriptArrayExtendsPrefix,
  transcriptArrayPreservesShape,
  transcriptRowEstimate,
  transcriptScrollIntent,
  shouldFollowTranscript,
  discoveryRevisionIsFresh,
  mergeDiscoveredSessions,
  attachmentSummaryText,
  mergeTranscriptItem,
  lastUserRequestContent,
  pendingToolApprovals,
  readerToolSummary,
  recentUserRequests,
  searchTranscriptItems,
  summarizeToolRun,
  toolRunCollapsed,
  completeMarkdownBlocks,
  streamingMarkdownParts,
  streamingMarkdownState,
  TRANSCRIPT_BOTTOM_EPSILON_PX,
  turnStartBlockIds,
  withoutStatusLineWork,
  updateTranscriptItem,
  type TurnActivityKind,
} from "./transcript-utils";

describe("streamingMarkdownParts", () => {
  it("renders completed paragraphs while retaining unfinished text", () => {
    expect(streamingMarkdownParts("**done**\n\npartial")).toEqual({ complete: "**done**\n\n", pending: "partial" });
  });

  it("does not split on blank lines inside an open fence", () => {
    const content = "```ts\nconst x = 1;\n\nstill code";
    expect(streamingMarkdownParts(content)).toEqual({ complete: "", pending: content });
  });

  it("commits closed fences and preserves all characters", () => {
    const content = "~~~js\nx\n~~~\nremaining";
    const parts = streamingMarkdownParts(content);
    expect(parts.complete).toBe("~~~js\nx\n~~~\n");
    expect(parts.complete + parts.pending).toBe(content);
  });

  it("does not close a fence with a shorter or different marker", () => {
    const content = "````ts\nx\n```\n\n~~~\n";
    expect(streamingMarkdownParts(content).complete).toBe("");
  });

  it("keeps earlier closed blocks stable when a later block commits", () => {
    const first = streamingMarkdownParts("**a**\n\n");
    const second = streamingMarkdownParts("**a**\n\n**b**\n\npartial");
    const firstBlocks = completeMarkdownBlocks(first.complete);
    const secondBlocks = completeMarkdownBlocks(second.complete);
    expect(firstBlocks).toEqual(["**a**\n\n"]);
    expect(secondBlocks).toEqual(["**a**\n\n", "**b**\n\n"]);
    expect(secondBlocks[0]).toBe(firstBlocks[0]);
    expect(second.complete).toBe(secondBlocks.join(""));
    expect(second.pending).toBe("partial");
  });

  it("keeps a fence with internal blank lines as one block", () => {
    const content = "para\n\n```\nline\n\nline\n```\n";
    const parts = streamingMarkdownParts(content);
    expect(completeMarkdownBlocks(parts.complete)).toEqual([
      "para\n\n",
      "```\nline\n\nline\n```\n",
    ]);
    expect(parts.pending).toBe("");
  });
});

describe("streamingMarkdownState", () => {
  it("scans appended text and matches a full scan", () => {
    const first = streamingMarkdownState("**a**\n\npartial");
    const second = streamingMarkdownState(
      "**a**\n\npartial done\n\nnext",
      first,
    );
    const whole = streamingMarkdownState("**a**\n\npartial done\n\nnext");
    expect(second.blocks).toEqual(["**a**\n\n", "partial done\n\n"]);
    expect(second.boundary).toBe(whole.boundary);
    expect(second.pending).toBe("next");
  });

  it("falls back to a full scan when the stream is replaced", () => {
    const first = streamingMarkdownState("old\n\n");
    const second = streamingMarkdownState("new\n\npending", first);
    expect(second.blocks).toEqual(["new\n\n"]);
    expect(second.pending).toBe("pending");
  });

  it("keeps a fence intact across an append", () => {
    const first = streamingMarkdownState("```\nline\n");
    const second = streamingMarkdownState("```\nline\n\nmore\n```\n", first);
    expect(second.blocks).toEqual(["```\nline\n\nmore\n```\n"]);
    expect(second.pending).toBe("");
  });

  it("incrementally scans long lists without blank lines and reuses blocks array", () => {
    let content = "Intro\n\n";
    let state = streamingMarkdownState(content);
    const stableBlocks = state.blocks;
    for (let index = 1; index <= 120; index += 1) {
      content += `- item ${index}: details for streaming row ${index}\n`;
      state = streamingMarkdownState(content, state);
      expect(state.blocks).toBe(stableBlocks);
    }
    const whole = streamingMarkdownState(content);
    expect(state.boundary).toBe(whole.boundary);
    expect(state.blocks).toEqual(whole.blocks);
    expect(state.pending).toBe(whole.pending);

    content += "\nClosing paragraph";
    state = streamingMarkdownState(content, state);
    const finalWhole = streamingMarkdownState(content);
    expect(state.boundary).toBe(finalWhole.boundary);
    expect(state.blocks).toEqual(finalWhole.blocks);
    expect(state.pending).toBe("Closing paragraph");
  });

  it("handles fence markers split across partial lines", () => {
    let state = streamingMarkdownState("``");
    state = streamingMarkdownState("```ts\n", state);
    state = streamingMarkdownState("```ts\nconst a = 1;\n\nconst b = 2;\n``", state);
    expect(state.blocks).toEqual([]);
    state = streamingMarkdownState("```ts\nconst a = 1;\n\nconst b = 2;\n```\nnext", state);
    expect(state.blocks).toEqual(["```ts\nconst a = 1;\n\nconst b = 2;\n```\n"]);
    expect(state.pending).toBe("next");
  });
});

describe("currentTurnWork", () => {
  const user = {
    id: "user-1",
    kind: "message" as const,
    sessionId: "s",
    role: "user" as const,
    content: "고쳐 줘",
    createdAt: "now",
  };
  const call = {
    id: "work",
    kind: "tool" as const,
    sessionId: "s",
    name: "bash",
    description: "Running tests",
    status: "running" as const,
    createdAt: "now",
  };
  const emoticon: Record<TurnActivityKind, string> = {
    thinking: "coding",
    tool: "coding",
    waiting: "sleepy",
    approval: "surprised",
    done: "celebrate",
    error: "crying",
  };

  it("maps a running or pending tool to the coding emoticon", () => {
    const running = currentTurnWork([user, call], { status: "running" });
    expect(running).toMatchObject({ kind: "tool" });
    expect(gajaeEmoticonFor(running!.kind)).toBe("coding");
    const pending = currentTurnWork(
      [user, { ...call, status: "pending" }],
      { status: "running" },
    );
    expect(pending?.kind).toBe("tool");
    expect(gajaeEmoticonFor("tool")).toBe(emoticon.tool);
  });

  it("maps a streaming thought and a quiet running turn to thinking", () => {
    const thought = currentTurnWork(
      [
        user,
        {
          id: "t",
          kind: "thought" as const,
          sessionId: "s",
          content: "...",
          streaming: true,
          createdAt: "now",
        },
      ],
      { status: "running" },
    );
    expect(thought).toMatchObject({ kind: "thinking" });
    expect(gajaeEmoticonFor("thinking")).toBe("coding");
    expect(currentTurnWork([user], { status: "running" })).toMatchObject({
      kind: "thinking",
    });
    expect(currentTurnWork([user], { status: "running" })?.label).toBeUndefined();
  });

  it("hides the row while assistant text is streaming", () => {
    expect(
      currentTurnWork(
        [
          user,
          {
            id: "a",
            kind: "message" as const,
            sessionId: "s",
            role: "assistant" as const,
            content: "답",
            streaming: true,
            createdAt: "now",
          },
        ],
        { status: "running" },
      ),
    ).toBeNull();
  });

  it("maps approval to surprised and does not repeat the banner's 승인 대기 wording", () => {
    const work = currentTurnWork(
      [user, { ...call, status: "approval-required" }],
      { status: "waiting" },
    );
    expect(work).toMatchObject({
      kind: "approval",
      label: "승인이 필요해요",
    });
    expect(gajaeEmoticonFor("approval")).toBe("surprised");
    expect(work?.label).not.toContain("승인 대기");
  });

  it("lets approval win over a streaming answer later in the turn", () => {
    const work = currentTurnWork(
      [
        user,
        { ...call, status: "approval-required" },
        {
          id: "a",
          kind: "message" as const,
          sessionId: "s",
          role: "assistant" as const,
          content: "답",
          streaming: true,
          createdAt: "now",
        },
      ],
      { status: "running" },
    );
    expect(work?.kind).toBe("approval");
  });

  it("maps input-needed to sleepy, separate from a running turn", () => {
    const work = currentTurnWork([user], { status: "waiting" });
    expect(work).toMatchObject({
      kind: "waiting",
      label: "입력을 기다리고 있어요",
    });
    expect(gajaeEmoticonFor("waiting")).toBe("sleepy");
  });

  it("does not present unverified background work as running or completed", () => {
    expect(currentTurnWork([user, { ...call, status: "running" }], { status: "unknown" })).toEqual({
      kind: "waiting", label: "백그라운드 작업 상태를 확인할 수 없습니다",
    });
  });

  it("maps a failed session to crying even if a stale stream flag remains", () => {
    const work = currentTurnWork(
      [
        user,
        {
          id: "a",
          kind: "message" as const,
          sessionId: "s",
          role: "assistant" as const,
          content: "답",
          streaming: true,
          createdAt: "now",
        },
      ],
      { status: "failed" },
    );
    expect(work).toMatchObject({ kind: "error", label: "오류가 났어요" });
    expect(gajaeEmoticonFor("error")).toBe("crying");
  });

  it("maps a finished turn to celebrate, and ignores a completed tool from the previous turn", () => {
    expect(currentTurnWork([user, { ...call, status: "completed" }], { status: "idle" })).toMatchObject({
      kind: "done",
    });
    expect(gajaeEmoticonFor("done")).toBe("celebrate");
    const next = currentTurnWork(
      [{ ...call, status: "running" }, { ...user, id: "user-2" }],
      { status: "running" },
    );
    expect(next?.kind).toBe("thinking");
  });

  it("names compaction instead of the rotating working phrases", () => {
    expect(currentTurnWork([], { status: "idle", phase: "compacting" })).toEqual({
      kind: "thinking",
      label: "세션 context 압축 중",
    });
  });

  it("keeps one progress-row height for every kind and a stable id per turn", () => {
    const kinds: TurnActivityKind[] = [
      "thinking",
      "tool",
      "waiting",
      "approval",
      "done",
      "error",
    ];
    for (const kind of kinds) {
      expect(transcriptRowEstimate("progress")).toBe(GAJAE_PROGRESS_ROW_HEIGHT);
      expect(gajaeEmoticonFor(kind)).toBe(emoticon[kind]);
    }
    expect(transcriptRowEstimate("item")).toBe(140);
    expect(transcriptRowEstimate("tools")).toBe(140);
    expect(progressBlockId("session-1", "user-1")).toBe(
      progressBlockId("session-1", "user-1"),
    );
    expect(progressBlockId("session-1", "user-2")).not.toBe(
      progressBlockId("session-1", "user-1"),
    );
  });

  it("reserves exactly the progress height when the row is appended, and not for an old session", () => {
    const items = [user, { ...call, status: "completed" as const }];
    const grouped = groupTranscriptItems(items);
    const running = resolveTurnProgress(items, { status: "running" }, "session-1", undefined, 1_000);
    expect(running.progress?.work.kind).toBe("thinking");
    const withRow = appendProgressBlock(grouped, running.progress);
    expect(withRow.slice(0, grouped.length).map((block) => block.id)).toEqual(
      grouped.map((block) => block.id),
    );
    expect(withRow.at(-1)?.id).toBe(running.progress?.id);
    const estimate = (blocks: readonly { kind: string }[]) =>
      blocks.reduce(
        (sum, block) =>
          sum + transcriptRowEstimate(block.kind === "progress" ? "progress" : "item"),
        0,
      );
    expect(estimate(withRow) - estimate(grouped)).toBe(GAJAE_PROGRESS_ROW_HEIGHT);

    const stillRunning = resolveTurnProgress(
      [user, call],
      { status: "running" },
      "session-1",
      running.stored,
      4_000,
    );
    expect(stillRunning.progress?.id).toBe(running.progress?.id);
    expect(stillRunning.progress?.work.kind).toBe("tool");
    expect(estimate(appendProgressBlock(grouped, stillRunning.progress)) - estimate(grouped)).toBe(
      GAJAE_PROGRESS_ROW_HEIGHT,
    );

    const finished = resolveTurnProgress(
      items,
      { status: "idle" },
      "session-1",
      stillRunning.stored,
      70_000,
    );
    expect(finished.progress?.work.kind).toBe("done");
    expect(finished.progress && elapsedTurnMs(finished.progress.clock, 70_000)).toBe(69_000);
    expect(estimate(appendProgressBlock(grouped, finished.progress)) - estimate(grouped)).toBe(
      GAJAE_PROGRESS_ROW_HEIGHT,
    );

    expect(
      resolveTurnProgress(items, { status: "idle" }, "session-1", undefined, 5_000).progress,
    ).toBeNull();
  });

  it("keeps the clock running while the answer streams, then leaves only the summary", () => {
    const items = [user, call];
    const started = resolveTurnProgress(items, { status: "running" }, "s", undefined, 1_000);
    const streaming = resolveTurnProgress(
      [
        user,
        {
          id: "a",
          kind: "message" as const,
          sessionId: "s",
          role: "assistant" as const,
          content: "답",
          streaming: true,
          createdAt: "now",
        },
      ],
      { status: "running" },
      "s",
      started.stored,
      5_000,
    );
    expect(streaming.progress).toBeNull();
    expect(streaming.stored?.clock.heldAt).toBeUndefined();
    const done = resolveTurnProgress(
      [
        user,
        {
          id: "a",
          kind: "message" as const,
          sessionId: "s",
          role: "assistant" as const,
          content: "답",
          createdAt: "now",
        },
      ],
      { status: "idle" },
      "s",
      streaming.stored,
      8_000,
    );
    expect(done.progress?.work.kind).toBe("done");
    expect(done.progress && elapsedTurnMs(done.progress.clock, 8_000)).toBe(7_000);
  });

  it("pauses the clock while waiting and carries the approval actions", () => {
    const started = resolveTurnProgress([user], { status: "running" }, "s", undefined, 1_000);
    const waiting = resolveTurnProgress([user], { status: "waiting" }, "s", started.stored, 4_000);
    expect(waiting.progress?.work.kind).toBe("waiting");
    expect(waiting.progress?.clock.heldAt).toBe(4_000);
    expect(waiting.progress && elapsedTurnMs(waiting.progress.clock, 9_000)).toBe(3_000);
    const approval = resolveTurnProgress(
      [
        user,
        {
          ...call,
          status: "approval-required" as const,
          permissionOptions: [
            { optionId: "no", kind: "reject_once" as const, name: "Reject" },
            { optionId: "yes", kind: "allow_once" as const, name: "Allow" },
          ],
        },
      ],
      { status: "waiting" },
      "s",
      waiting.stored,
      6_000,
    );
    expect(approval.progress?.approval).toEqual({
      toolId: "work",
      deny: { optionId: "no", name: "Reject" },
      allow: { optionId: "yes", name: "Allow" },
    });
    expect(approval.progress && elapsedTurnMs(approval.progress.clock, 9_000)).toBe(3_000);
  });

  it("offers 이번만 허용 and 거절 on the progress row, not the first grant or refusal listed", () => {
    const progress = resolveTurnProgress(
      [
        user,
        {
          ...call,
          status: "approval-required" as const,
          permissionOptions: [
            { optionId: "folder", kind: "allow_session" as const, name: "Approve Directory" },
            { optionId: "always", kind: "allow_always" as const, name: "Always" },
            { optionId: "once", kind: "allow_once" as const, name: "Allow once" },
            { optionId: "never", kind: "reject_always" as const, name: "Never" },
            { optionId: "no", kind: "reject_once" as const, name: "Reject" },
          ],
        },
      ],
      { status: "waiting" },
      "s",
      undefined,
      1_000,
    );
    expect(progress.progress?.approval).toEqual({
      toolId: "work",
      deny: { optionId: "no", name: "Reject" },
      allow: { optionId: "once", name: "Allow once" },
    });
  });

  it("does not turn an approval we never saw running into a zero-length summary", () => {
    const opened = resolveTurnProgress(
      [user, { ...call, status: "approval-required" as const }],
      { status: "idle" },
      "s",
      undefined,
      1_000,
    );
    expect(opened.progress?.work.kind).toBe("approval");
    expect(opened.progress?.clock.ran).toBe(false);
    const settled = resolveTurnProgress(
      [user, { ...call, status: "approved" as const }],
      { status: "idle" },
      "s",
      opened.stored,
      2_000,
    );
    expect(settled.progress).toBeNull();
  });
});

const tool = (id: string): Extract<TranscriptItem, { kind: "tool" }> => ({
  id,
  sessionId: "session-1",
  kind: "tool",
  name: "bash",
  description: "bash",
  status: "completed",
  createdAt: "now",
});

const message: TranscriptItem = {
  id: "message-1",
  sessionId: "session-1",
  kind: "message",
  role: "assistant",
  content: "Hello",
  createdAt: "now",
};

const notice: TranscriptItem = {
  id: "notice-1",
  sessionId: "session-1",
  kind: "notice",
  tone: "neutral",
  title: "Ready",
  content: "Done",
  createdAt: "now",
};

describe("copyableMessageText", () => {
  it("keeps the visible request body and drops attachment instructions", () => {
    expect(
      copyableMessageText(
        'inspect this\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
      ),
    ).toBe("inspect this");
  });
});

describe("attachmentSummaryText", () => {
  it("names the attached images so the bubble shows what was sent", () => {
    expect(
      attachmentSummaryText(
        'inspect this\n\n<local-images>\n- "/tmp/shot.png"\n- "/tmp/two.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
      ),
    ).toEqual(["shot.png", "two.png"]);
  });

  it("names attached files too", () => {
    expect(
      attachmentSummaryText(
        'read it\n\n<local-files>\n- "/tmp/a/report.pdf"\n</local-files>\nUse the read tool on these local files when their contents are needed.',
      ),
    ).toEqual(["report.pdf"]);
  });

  it("names a file once when its original and saved copy are both given", () => {
    const content = `look\n\n${localFilesBlock([{ path: "/data/attachments/__.md", originalPath: "/Users/me/메모.md" }])}`;
    expect(attachmentSummaryText(content)).toEqual(["메모.md"]);
    expect(copyableMessageText(content)).toBe("look");
  });

  it("hides the storage prefix of a saved attachment", () => {
    expect(
      attachmentSummaryText(
        '<local-files>\n- "/data/attachments/1798672690383002000-0a6af97a1ca42102631505df-report.pdf"\n</local-files>',
      ),
    ).toEqual(["report.pdf"]);
  });

  it("stays empty for a plain message", () => {
    expect(attachmentSummaryText("just text")).toEqual([]);
  });
});

describe("recentUserRequests", () => {
  it("returns the latest three user requests newest first and removes attachment boilerplate", () => {
    const user = (id: string, content: string): TranscriptItem => ({
      id,
      sessionId: "session-1",
      kind: "message",
      role: "user",
      content,
      createdAt: id,
    });
    expect(
      recentUserRequests([
        user("1", "first"),
        message,
        user("2", "second"),
        user("3", "third"),
        user(
          "4",
          'inspect\n\n<local-attachments>\n- "/tmp/screen.png"\n</local-attachments>\nUse the read tool on these local paths when their contents are needed.',
        ),
      ]),
    ).toEqual([
      { id: "4", text: "inspect", createdAt: "4" },
      { id: "3", text: "third", createdAt: "3" },
      { id: "2", text: "second", createdAt: "2" },
    ]);
  });

  it("stops after the newest requests instead of parsing the whole history", () => {
    const user = (id: string, content: string): TranscriptItem => ({
      id,
      sessionId: "session-1",
      kind: "message",
      role: "user",
      content,
      createdAt: id,
    });
    const old = user("old", "old request");
    Object.defineProperty(old, "content", {
      enumerable: true,
      get() {
        throw new Error("parsed a request outside the limit");
      },
    });
    const items: TranscriptItem[] = [old];
    for (let index = 0; index < 500; index += 1) items.push({ ...message, id: `m${index}` });
    items.push(user("2", "second"), user("3", "third"), user("4", "fourth"));
    let requests: ReturnType<typeof recentUserRequests> | undefined;
    expect(() => {
      requests = recentUserRequests(items);
    }).not.toThrow();
    expect(requests?.map((request) => request.id)).toEqual(["4", "3", "2"]);
  });

  it("uses attachment names when the request has no text", () => {
    const item: TranscriptItem = {
      id: "1",
      sessionId: "session-1",
      kind: "message",
      role: "user",
      content:
        '<local-attachments>\n- "/tmp/report.pdf"\n</local-attachments>\nUse the read tool on these local paths when their contents are needed.',
      createdAt: "now",
    };
    expect(recentUserRequests([item])).toEqual([
      { id: "1", text: "첨부: report.pdf", createdAt: "now" },
    ]);
  });
});

describe("updateTranscriptItem", () => {
  it("clones only the changed session and item", () => {
    const otherSession = [notice];
    const transcripts = {
      "session-1": [notice, message],
      "session-2": otherSession,
    };

    const updated = updateTranscriptItem(
      transcripts,
      "session-1",
      message.id,
      (item) =>
        item.kind === "message"
          ? { ...item, content: `${item.content} world` }
          : item,
    );

    expect(updated).not.toBe(transcripts);
    expect(updated["session-1"]).not.toBe(transcripts["session-1"]);
    expect(updated["session-1"][0]).toBe(notice);
    expect(updated["session-1"][1]).toMatchObject({ content: "Hello world" });
    expect(updated["session-2"]).toBe(otherSession);
  });

  it("preserves references when the target is absent or unchanged", () => {
    const transcripts = { "session-1": [message] };

    expect(
      updateTranscriptItem(transcripts, "missing", message.id, (item) => item),
    ).toBe(transcripts);
    expect(
      updateTranscriptItem(transcripts, "session-1", "missing", (item) => item),
    ).toBe(transcripts);
    expect(
      updateTranscriptItem(
        transcripts,
        "session-1",
        message.id,
        (item) => item,
      ),
    ).toBe(transcripts);
  });

  it("tracks shape preservation directionally across chains and breaks on structural edits", () => {
    const base: TranscriptItem[] = [notice, message];
    let transcripts: Record<string, TranscriptItem[]> = { "session-1": base };
    let mid = base;
    for (let step = 1; step <= 20; step += 1) {
      transcripts = updateTranscriptItem(
        transcripts,
        "session-1",
        message.id,
        (item) =>
          item.kind === "message"
            ? { ...item, content: `chunk-${step}` }
            : item,
      );
      if (step === 10) mid = transcripts["session-1"]!;
    }
    const latest = transcripts["session-1"]!;

    expect(transcriptArrayPreservesShape(base, base)).toBe(true);
    expect(transcriptArrayPreservesShape(latest, base)).toBe(true);
    expect(transcriptArrayPreservesShape(latest, mid)).toBe(true);
    expect(transcriptArrayPreservesShape(base, latest)).toBe(false);
    expect(transcriptArrayPreservesShape(mid, latest)).toBe(false);

    const appended = mergeTranscriptItem(latest, {
      ...message,
      id: "m-extra",
      content: "appended",
    });
    expect(transcriptArrayPreservesShape(appended, latest)).toBe(false);
    expect(transcriptArrayExtendsPrefix(appended, latest)).toBe(true);
    expect(transcriptArrayExtendsPrefix(latest, appended)).toBe(false);
    expect(transcriptArrayExtendsPrefix(latest, base)).toBe(false);

    const appendedTwice = mergeTranscriptItem(appended, {
      ...message,
      id: "m-extra-2",
      content: "appended-2",
    });
    expect(transcriptArrayExtendsPrefix(appendedTwice, appended)).toBe(true);
    expect(transcriptArrayExtendsPrefix(appendedTwice, latest)).toBe(false);
  });

  it("does not retain strong chains of intermediate derived arrays", async () => {
    v8.setFlagsFromString("--expose-gc");
    const triggerGc = vm.runInNewContext("gc") as () => void;

    const buildShapeChain = () => {
      const root: TranscriptItem[] = [notice, message];
      let current = root;
      let middleRef: WeakRef<TranscriptItem[]> | undefined;
      for (let step = 1; step <= 40; step += 1) {
        current = mergeTranscriptItem(current, {
          ...message,
          content: `stream-${step}`,
        });
        if (step === 20) middleRef = new WeakRef(current);
      }
      return { root, latest: current, middleRef: middleRef! };
    };

    const buildPrefixChain = () => {
      let current: TranscriptItem[] = [notice];
      let middleRef: WeakRef<TranscriptItem[]> | undefined;
      for (let step = 1; step <= 40; step += 1) {
        current = mergeTranscriptItem(current, {
          ...message,
          id: `item-${step}`,
          content: `payload-${step}`,
        });
        if (step === 20) middleRef = new WeakRef(current);
      }
      return { latest: current, middleRef: middleRef! };
    };

    const shape = buildShapeChain();
    const prefix = buildPrefixChain();

    await new Promise((resolve) => setTimeout(resolve, 0));
    triggerGc();
    await new Promise((resolve) => setTimeout(resolve, 0));
    triggerGc();

    expect(transcriptArrayPreservesShape(shape.latest, shape.root)).toBe(true);
    expect(shape.middleRef.deref()).toBeUndefined();
    expect(prefix.middleRef.deref()).toBeUndefined();
  });
});

describe("mergeTranscriptItem", () => {
  const message = (id: string, content: string): TranscriptItem =>
    ({
      kind: "message",
      id,
      sessionId: "s",
      role: "assistant",
      content,
      createdAt: "00:00",
    }) as TranscriptItem;

  const tool = (
    id: string,
    status: string,
    output?: string,
  ): TranscriptItem =>
    ({
      kind: "tool",
      id,
      sessionId: "s",
      name: "bash",
      description: "bash",
      status,
      createdAt: "00:00",
      ...(output ? { output } : {}),
    }) as unknown as TranscriptItem;

  it("keeps a running tool call running when a rescan reports no outcome", () => {
    const merged = mergeTranscriptItem(
      [tool("call-1", "running")],
      tool("call-1", "cancelled"),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "call-1", status: "running" });
  });

  it("accepts a real outcome for a running tool call", () => {
    expect(
      mergeTranscriptItem(
        [tool("call-1", "running")],
        tool("call-1", "completed", "done"),
      )[0],
    ).toMatchObject({ status: "completed", output: "done" });
    expect(
      mergeTranscriptItem([tool("c", "running")], tool("c", "failed"))[0],
    ).toMatchObject({ status: "failed" });
  });

  it("appends an item the history has not seen", () => {
    const items = [message("a", "one")];
    expect(mergeTranscriptItem(items, message("b", "two")).map((i) => i.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("drops a replayed live user chunk when the local echo already shows it", () => {
    const local = {
      ...message("local-prompt-1", "커밋하고 다음 후보"),
      role: "user",
    } as TranscriptItem;
    const replay = {
      ...message("gjc-message-u1", "커밋하고  다음 후보"),
      role: "user",
    } as TranscriptItem;

    const merged = mergeTranscriptItem([local], replay);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toBe(local);

    const next = {
      ...message("gjc-message-u2", "다른 요청"),
      role: "user",
    } as TranscriptItem;
    expect(mergeTranscriptItem([local], next)).toHaveLength(2);
  });

  it("replaces a republished item instead of duplicating it", () => {
    const items = [message("a", "one"), message("b", "running")];
    const merged = mergeTranscriptItem(items, message("b", "done"));
    expect(merged.map((i) => i.id)).toEqual(["a", "b"]);
    expect(
      merged.find((i) => i.id === "b") as Extract<
        TranscriptItem,
        { kind: "message" }
      >,
    ).toMatchObject({ content: "done" });
  });

  it("keeps the local thumbnails when the persisted rebuild replaces the row", () => {
    const local = {
      kind: "message",
      id: "local-prompt-1",
      sessionId: "s",
      role: "user",
      content:
        '이거 봐줘\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
      createdAt: "00:00",
      images: [
        {
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          data: "AAAA",
          path: "/tmp/shot.png",
        },
      ],
    } as unknown as TranscriptItem;
    const rebuilt = {
      kind: "message",
      id: "shared-message-9",
      sessionId: "s",
      role: "user",
      content: local.kind === "message" ? local.content : "",
      createdAt: "00:01",
    } as unknown as TranscriptItem;

    const merged = mergeTranscriptItem([local], rebuilt);

    expect(merged).toHaveLength(1);
    expect(merged[0]!.id).toBe("shared-message-9");
    expect(
      (merged[0] as Extract<TranscriptItem, { kind: "message" }>).images,
    ).toEqual(local.kind === "message" ? local.images : undefined);
  });

  it("keeps untouched items by reference so memoized rows do not re-render", () => {
    const first = message("a", "one");
    const merged = mergeTranscriptItem([first], message("b", "two"));
    expect(merged[0]).toBe(first);
  });

  it("retires the streamed copy when the persisted rebuild of the same reply arrives", () => {
    const items = [
      message("gjc-message-m1", "답이 나왔습니다."),
      message("call-1", "tool"),
    ];
    const merged = mergeTranscriptItem(
      items,
      message("shared-message-r1", "답이 나왔습니다."),
    );
    expect(merged.map((i) => i.id)).toEqual(["shared-message-r1", "call-1"]);
  });

  it("does not retire a streamed message whose body differs", () => {
    const items = [message("gjc-message-m1", "first reply")];
    const merged = mergeTranscriptItem(
      items,
      message("shared-message-r1", "second reply"),
    );
    expect(merged.map((i) => i.id)).toEqual([
      "gjc-message-m1",
      "shared-message-r1",
    ]);
  });

  it("retires the echoed request when its persisted rebuild arrives", () => {
    const echo = {
      ...message("local-prompt-9", "음 좀 고셔진거 같네"),
      role: "user" as const,
    };
    const rebuilt = {
      ...message("shared-message-abc", "음 좀 고셔진거 같네"),
      role: "user" as const,
    };
    expect(mergeTranscriptItem([echo], rebuilt).map((i) => i.id)).toEqual([
      "shared-message-abc",
    ]);
  });

  it("retires the local cancellation notice when the persisted one arrives", () => {
    const local = {
      kind: "notice",
      id: "gjc-cancelled-3",
      sessionId: "s",
      title: "작업 취소됨",
      content: "진행 중인 작업이 취소되어 종료됐습니다.",
      tone: "neutral",
      createdAt: "08:50",
    } as unknown as TranscriptItem;
    const rebuilt = {
      ...local,
      id: "shared-cancelled-def",
    } as TranscriptItem;
    expect(mergeTranscriptItem([local], rebuilt).map((i) => i.id)).toEqual([
      "shared-cancelled-def",
    ]);
  });
});

describe("cacheTranscript", () => {
  it("evicts the least recently used transcript without cloning retained items", () => {
    const first = [message];
    const second = [notice];
    const third = [
      {
        ...message,
        id: "message-3",
        sessionId: "session-3",
      } satisfies TranscriptItem,
    ];
    const cached = cacheTranscript(
      { "session-1": first, "session-2": second },
      "session-3",
      third,
      2,
    );

    expect(Object.keys(cached)).toEqual(["session-2", "session-3"]);
    expect(cached["session-2"]).toBe(second);
    expect(cached["session-3"]).toBe(third);
  });

  it("refreshes cache recency and preserves an already-recent cache", () => {
    const transcripts = { "session-1": [message], "session-2": [notice] };
    const refreshed = cacheTranscript(
      transcripts,
      "session-1",
      transcripts["session-1"],
      2,
    );

    expect(Object.keys(refreshed)).toEqual(["session-2", "session-1"]);
    expect(
      cacheTranscript(refreshed, "session-1", refreshed["session-1"], 2),
    ).toBe(refreshed);
  });

  it("reuses transcript and item references when polling returns equal data", () => {
    const transcripts = { "session-1": [message, notice] };
    const refreshed = cacheTranscript(transcripts, "session-1", [
      { ...message },
      { ...notice },
    ]);

    expect(refreshed).toBe(transcripts);
    expect(refreshed["session-1"]).toBe(transcripts["session-1"]);
    expect(refreshed["session-1"][0]).toBe(message);
  });

  it("does not serialize unchanged rows when one row is appended", () => {
    const history = Array.from({ length: 500 }, (_value, index) => ({
      ...message,
      id: `message-${index}`,
    })) as TranscriptItem[];
    const poison = { ...message, id: "message-0" } as TranscriptItem;
    Object.defineProperty(poison, "poison", {
      enumerable: true,
      get() {
        throw new Error("serialized an unchanged row");
      },
    });
    history[0] = poison;
    const transcripts = { "session-1": history };
    let cached: Record<string, TranscriptItem[]> | undefined;
    expect(() => {
      cached = cacheTranscript(transcripts, "session-1", [
        ...history,
        { ...message, id: "message-new" } as TranscriptItem,
      ]);
    }).not.toThrow();
    expect(cached?.["session-1"]).toHaveLength(history.length + 1);
    expect(cached?.["session-1"][0]).toBe(poison);
    expect(cached?.["session-1"].at(-1)?.id).toBe("message-new");
  });

  it("replaces the immediate renderer prompt with its backend acknowledgement", () => {
    const local = { ...message, id: "local-prompt-renderer-1", role: "user" as const, content: "new request" };
    const ack = { ...local, id: "local-prompt-99" };
    const merged = mergeTranscriptItem([local], ack);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe(ack.id);
    const repeat = { ...local, id: "local-prompt-renderer-2" };
    expect(mergeTranscriptItem(merged, repeat)).toHaveLength(2);
  });

  it("retires one renderer echo when a durable user event has a backend-specific id", () => {
    const local = { ...message, id: "local-prompt-renderer-1", role: "user" as const, content: "same request" };
    const second = { ...local, id: "local-prompt-renderer-2" };
    const durable = { ...local, id: "message-99" };
    const merged = mergeTranscriptItem([local, second], durable);
    expect(merged.map((item) => item.id)).toEqual([durable.id, second.id]);
    expect(mergeTranscriptItem(merged, durable).map((item) => item.id)).toEqual([durable.id, second.id]);
  });

  it("retires the renderer prompt when a controller transcript carries its echo", () => {
    const renderer = { ...message, id: "local-prompt-renderer-1", role: "user" as const, content: "너가 해결해줘 송수신 제대로 안돼" };
    const controllerEcho = { ...renderer, id: "local-prompt-7" };
    const synced = cacheTranscript({ "session-1": [renderer] }, "session-1", [controllerEcho]);
    expect(synced["session-1"].map((item) => item.id)).toEqual(["local-prompt-7"]);
    const durable = { ...renderer, id: "shared-message-1" };
    const settled = cacheTranscript(synced, "session-1", [durable]);
    expect(settled["session-1"].map((item) => item.id)).toEqual(["shared-message-1"]);
  });

  it("does not multiply an unconfirmed echo on repeated incremental cache writes", () => {
    const echo = { ...message, id: "local-prompt-1", role: "user" as const, content: "멍텔모아만 타겟으로 열어야해" };
    let cached: Record<string, TranscriptItem[]> = { "session-1": [echo] };
    for (let index = 0; index < 6; index += 1) {
      cached = cacheTranscript(cached, "session-1", [...cached["session-1"], tool(`tool-${index}`)]);
    }
    expect(cached["session-1"].filter((item) => item.id === echo.id)).toHaveLength(1);
  });

  it("keeps an optimistic user message until polling confirms it", () => {
    const optimistic = {
      ...message,
      id: "local-prompt-1",
      role: "user" as const,
      content: "steer now",
    };
    const transcripts = { "session-1": [message, optimistic] };

    const pending = cacheTranscript(transcripts, "session-1", [{ ...message }]);
    expect(pending["session-1"].at(-1)).toBe(optimistic);

    const confirmed = cacheTranscript(pending, "session-1", [
      { ...message },
      { ...message, id: "remote-user-2", role: "user", content: "steer now" },
    ]);
    expect(
      confirmed["session-1"].some((item) => item.id === optimistic.id),
    ).toBe(false);
  });
  it("keeps a controller-echoed prompt or steer until the sync confirms it", () => {
    const echo = {
      ...message,
      id: "local-prompt-7",
      role: "user" as const,
      content: "지금 바로 확인해",
    };
    const transcripts = { "session-1": [message, echo] };

    const pending = cacheTranscript(transcripts, "session-1", [{ ...message }]);
    expect(pending["session-1"].at(-1)).toBe(echo);

    const confirmed = cacheTranscript(pending, "session-1", [
      { ...message },
      {
        ...message,
        id: "gjc-message-9",
        role: "user" as const,
        content: "지금 바로 확인해",
      },
    ]);
    expect(confirmed["session-1"].some((item) => item.id === echo.id)).toBe(
      false,
    );
  });

  it("drops the echo when the confirming remote row was already on screen", () => {
    const remote = {
      ...message,
      id: "shared-message-user-1",
      role: "user" as const,
      content: "만약 저거 반영 안하면 앱에는 어떤 일이 있지 ?",
    };
    const echo = {
      ...message,
      id: "local-prompt-3",
      role: "user" as const,
      content: "만약 저거 반영 안하면 앱에는 어떤 일이 있지 ?",
    };
    const settled = cacheTranscript({ "session-1": [remote, echo] }, "session-1", [
      remote,
    ]);
    expect(settled["session-1"].map((item) => item.id)).toEqual([remote.id]);
  });

  it("swaps a live prompt for the file's row of the same request", () => {
    const live = { ...message, id: "session-1:live:msg-1", role: "user" as const, content: "같은 요청" };
    const file = { ...live, id: "session-1:e1" };
    const merged = mergeTranscriptItem([live], file);
    expect(merged.map((item) => item.id)).toEqual([file.id]);
    expect(merged[0]).toMatchObject({ content: "같은 요청" });
  });

  it("does not stack the window's own echo on a live prompt of the same request", () => {
    const live = { ...message, id: "session-1:live:msg-1", role: "user" as const, content: "같은 요청" };
    const echo = { ...live, id: "local-prompt-renderer-1" };
    expect(mergeTranscriptItem([live], echo).map((item) => item.id)).toEqual([live.id]);
  });

  it("keeps two live prompts of the same text apart", () => {
    const first = { ...message, id: "session-1:live:msg-1", role: "user" as const, content: "다시" };
    const second = { ...first, id: "session-1:live:msg-2" };
    expect(mergeTranscriptItem([first], second)).toHaveLength(2);
  });

  it("pairs repeated live prompts with their file rows one for one", () => {
    const live = (id: string) => ({ ...message, id: `session-1:live:${id}`, role: "user" as const, content: "다시" });
    const file = (id: string) => ({ ...live(id), id: `session-1:${id}` });
    let items = mergeTranscriptItem([], live("a"));
    items = mergeTranscriptItem(items, live("b"));
    items = mergeTranscriptItem(items, file("a"));
    items = mergeTranscriptItem(items, file("b"));
    expect(items.map((item) => item.id)).toEqual(["session-1:a", "session-1:b"]);
  });


  it("keeps two identical requests when only one has been confirmed", () => {
    const echoOne = {
      ...message,
      id: "local-prompt-1",
      role: "user" as const,
      content: "다시 해",
    };
    const echoTwo = { ...echoOne, id: "local-prompt-2" };
    const settled = cacheTranscript(
      { "session-1": [echoOne, echoTwo] },
      "session-1",
      [{ ...message, id: "shared-message-1", role: "user", content: "다시 해" }],
    );
    expect(settled["session-1"]).toHaveLength(2);
  });

  it("confirms an attachment-only request by its file names", () => {
    const echo = {
      ...message,
      id: "local-prompt-8",
      role: "user" as const,
      content: '\n\n<local-files>\n- "/tmp/a/report.pdf"\n</local-files>',
    };
    const settled = cacheTranscript({ "session-1": [echo] }, "session-1", [
      {
        ...message,
        id: "shared-message-2",
        role: "user" as const,
        content: '<local-files>\n- "/other/report.pdf"\n</local-files>',
      },
    ]);
    expect(settled["session-1"].map((item) => item.id)).toEqual([
      "shared-message-2",
    ]);
  });

  it("keeps a local echo's images on the persisted row that confirms it", () => {
    const images = [
      { id: "img-1", name: "shot.png", mimeType: "image/png", data: "abc" },
    ];
    const echo = {
      ...message,
      id: "local-prompt-1",
      role: "user" as const,
      content: "이거 봐줘",
      images,
    };
    const settled = cacheTranscript({ "session-1": [echo] }, "session-1", [
      {
        ...message,
        id: "shared-message-1",
        role: "user" as const,
        content:
          '이거 봐줘\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
      },
    ]);
    expect(settled["session-1"].map((item) => item.id)).toEqual([
      "shared-message-1",
    ]);
    const [row] = settled["session-1"];
    expect(row?.kind === "message" ? row.images : undefined).toEqual(images);
  });

  it("confirms an image echo against a persisted row that only records the count", () => {
    const images = [
      { id: "img-1", name: "shot.png", mimeType: "image/png", data: "abc" },
    ];
    const echo = {
      ...message,
      id: "local-prompt-image-count",
      role: "user" as const,
      content: "이거 봐줘",
      images,
    };
    const settled = cacheTranscript({ "session-1": [echo] }, "session-1", [
      {
        ...message,
        id: "shared-message-image-count",
        role: "user" as const,
        content: "이거 봐줘",
        imageCount: 1,
      },
    ]);
    expect(settled["session-1"].map((item) => item.id)).toEqual([
      "shared-message-image-count",
    ]);
    const [row] = settled["session-1"];
    expect(row?.kind === "message" ? row.images : undefined).toEqual(images);
  });

  it("keeps images on a same-id row when a full sync rebuilds it", () => {
    const images = [
      { id: "img-9", name: "chart.png", mimeType: "image/png", data: "xyz" },
    ];
    const durable = {
      ...message,
      id: "shared-message-9",
      role: "user" as const,
      content: "차트 봐줘",
      images,
    };
    const settled = cacheTranscript({ "session-1": [durable] }, "session-1", [
      { ...durable, images: undefined },
    ]);
    const [row] = settled["session-1"];
    expect(row?.kind === "message" ? row.images : undefined).toEqual(images);
  });

  it("reuses each unchanged row independently when another row changes", () => {
    const first = {
      ...message,
      id: "shared-message-1",
      role: "user" as const,
      content: "첫 번째",
    };
    const second = {
      ...message,
      id: "shared-message-2",
      role: "user" as const,
      content: "두 번째",
    };
    const changedSecond = { ...second, content: "바뀐 두 번째" };
    const firstChanged = cacheTranscript({ "session-1": [first, second] }, "session-1", [
      { ...first },
      changedSecond,
    ]);
    expect(firstChanged["session-1"][0]).toBe(first);
    expect(firstChanged["session-1"][1]).toBe(changedSecond);

    const sameLength = cacheTranscript({ "session-1": [first] }, "session-1", [
      { ...first, content: "첫 글자" },
    ]);
    expect(sameLength["session-1"][0]).not.toBe(first);
    expect(sameLength["session-1"][0]).toMatchObject({ content: "첫 글자" });

    const source = { "session-1": [first, second] };
    const kept = applyTranscriptRead(source, "session-1", [{ ...first }, { ...second }]);
    expect(kept).toBe(source);
    const olderSource = { "session-2": [first], "session-1": [second] };
    const older = applyTranscriptRead(olderSource, "session-2", [{ ...first }]);
    expect(older).not.toBe(olderSource);
    expect(Object.keys(older)).toEqual(["session-1", "session-2"]);
    expect(older["session-2"]?.[0]).toBe(first);

    const changedFirst = { ...first, content: "바뀐 첫 번째" };
    const secondUnchanged = cacheTranscript(
      { "session-1": [first, second] },
      "session-1",
      [changedFirst, { ...second }],
    );
    expect(secondUnchanged["session-1"][0]).toBe(changedFirst);
    expect(secondUnchanged["session-1"][1]).toBe(second);
  });

  it("gives each of two identical requests its own images", () => {
    const first = { id: "img-1", name: "one.png", mimeType: "image/png", data: "1" };
    const second = { id: "img-2", name: "two.png", mimeType: "image/png", data: "2" };
    const echo = (id: string, image: typeof first) => ({
      ...message,
      id,
      role: "user" as const,
      content: "다시 해",
      images: [image],
    });
    const remote = (id: string) => ({
      ...message,
      id,
      role: "user" as const,
      content:
        '다시 해\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
    });
    const settled = cacheTranscript(
      { "session-1": [echo("local-prompt-1", first), echo("local-prompt-2", second)] },
      "session-1",
      [remote("shared-message-1"), remote("shared-message-2")],
    );
    expect(settled["session-1"].map((item) => item.id)).toEqual([
      "shared-message-1",
      "shared-message-2",
    ]);
    const images = settled["session-1"].map((item) =>
      item.kind === "message" ? item.images?.[0]?.name : undefined,
    );
    expect(images).toEqual(["one.png", "two.png"]);
  });

  it("matches a repeated image request to its newest persisted occurrence", () => {
    const first = { id: "img-1", name: "one.png", mimeType: "image/png", data: "1" };
    const second = { id: "img-2", name: "two.png", mimeType: "image/png", data: "2" };
    const historical = {
      ...message,
      id: "shared-message-old",
      role: "user" as const,
      content: "다시 해",
      images: [first],
    };
    const echo = {
      ...message,
      id: "local-prompt-1",
      role: "user" as const,
      content: "다시 해",
      images: [second],
    };
    const settled = cacheTranscript(
      { "session-1": [historical, echo] },
      "session-1",
      [
        { ...historical, images: undefined },
        { ...message, id: "shared-message-new", role: "user" as const, content: "다시 해" },
      ],
    );
    expect(settled["session-1"].map((item) => item.id)).toEqual([
      "shared-message-old",
      "shared-message-new",
    ]);
    expect(
      settled["session-1"].map((item) =>
        item.kind === "message" ? item.images?.[0]?.name : undefined,
      ),
    ).toEqual(["one.png", "two.png"]);
  });

  it("keeps an unmatched image or steer request at the end until it is confirmed", () => {
    const optimistic = {
      ...message,
      id: "local-prompt-1",
      role: "user" as const,
      content: "이런 컴팩트 한건 왜 앱에 안뜨는거지 ?",
      images: [
        { id: "img-1", name: "shot.png", mimeType: "image/png", data: "abc" },
      ],
    };
    const existing = { ...message, id: "assistant-1" };
    const toolItem = tool("search-1");
    const transcripts = { "session-1": [existing, optimistic] };

    const pending = cacheTranscript(transcripts, "session-1", [
      existing,
      toolItem,
    ]);
    expect(pending["session-1"].map((item) => item.id)).toEqual([
      "assistant-1",
      "search-1",
      "local-prompt-1",
    ]);

    const confirmed = cacheTranscript(pending, "session-1", [
      existing,
      {
        ...optimistic,
        id: "remote-user-2",
        content:
          '이런 컴팩트 한건 왜 앱에 안뜨는거지 ?\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>\nThe user attached these images. You MUST inspect every image with the read tool before responding.',
        images: undefined,
      },
      toolItem,
    ]);
    expect(
      confirmed["session-1"].some((item) => item.id === optimistic.id),
    ).toBe(false);
  });
});

describe("summarizeToolRun", () => {
  type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;
  const toolOf = (id: string): ToolItem => tool(id) as ToolItem;
  const diffTool = (id: string, diff: string, targetPath: string): ToolItem => ({
    ...toolOf(id),
    diff,
    targetPath,
  });

  it("counts commands and files separately, excluding +++/--- headers from added/removed", () => {
    const summary = summarizeToolRun([
      toolOf("bash-1"),
      toolOf("bash-2"),
      diffTool(
        "edit-1",
        "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1,1 +1,2 @@\n-old\n+new\n+another",
        "src/App.tsx",
      ),
    ]);
    expect(summary.commandCount).toBe(2);
    expect(summary.fileCount).toBe(1);
    expect(summary.added).toBe(2);
    expect(summary.removed).toBe(1);
    expect(summary.allCompleted).toBe(true);
  });

  it("flags a run with any failed or approval-required call as needing attention", () => {
    const failed = summarizeToolRun([
      toolOf("a"),
      { ...toolOf("b"), status: "failed" },
    ]);
    expect(failed.failedCount).toBe(1);
    expect(failed.allCompleted).toBe(false);

    const pending = summarizeToolRun([
      { ...toolOf("c"), status: "approval-required" },
    ]);
    expect(pending.approvalRequiredCount).toBe(1);
    expect(pending.allCompleted).toBe(false);

    const clean = summarizeToolRun([toolOf("d"), toolOf("e")]);
    expect(clean.allCompleted).toBe(true);
  });

  it("counts a refused call apart from a failed one, and still holds the run open for it", () => {
    const refused = summarizeToolRun([
      toolOf("a"),
      { ...toolOf("b"), status: "denied" },
      { ...toolOf("c"), status: "denied" },
      { ...toolOf("d"), status: "failed" },
    ]);
    expect(refused.failedCount).toBe(1);
    expect(refused.deniedCount).toBe(2);
    expect(refused.allCompleted).toBe(false);
    const alone = summarizeToolRun([toolOf("e"), { ...toolOf("f"), status: "denied" }]);
    expect(alone.failedCount).toBe(0);
    expect(alone.deniedCount).toBe(1);
    expect(alone.allCompleted).toBe(false);
  });
});

describe("toolRunCollapsed", () => {
  it("collapses a clean run in basic mode but leaves a failed one open", () => {
    expect(toolRunCollapsed("basic", false, "auto")).toBe(true);
    expect(toolRunCollapsed("basic", true, "auto")).toBe(false);
  });

  it("honours an explicit collapse or expand, including after a failure", () => {
    expect(toolRunCollapsed("basic", true, "collapsed")).toBe(true);
    expect(toolRunCollapsed("basic", false, "expanded")).toBe(false);
    expect(toolRunCollapsed("reasoning", true, "collapsed")).toBe(false);
    expect(toolRunCollapsed("reader", true, "collapsed")).toBe(false);
  });
});

describe("readerToolSummary", () => {
  type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;
  const toolOf = (id: string): ToolItem => tool(id) as ToolItem;

  it("names an edit and counts only its own changed lines", () => {
    const summary = readerToolSummary({
      ...toolOf("edit-1"),
      name: "edit",
      targetPath: "src/retry.ts",
      diff: "--- a/src/retry.ts\n+++ b/src/retry.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+another",
    });
    expect(summary).toMatchObject({
      kind: "edit",
      target: "src/retry.ts",
      added: 2,
      removed: 1,
    });
    expect(summary.diff).toContain("+new");
  });

  it("keeps a shell command and a short result for the row", () => {
    const summary = readerToolSummary({
      ...toolOf("bash-1"),
      name: "bash",
      command: JSON.stringify({ command: "bun test retry.test.ts" }),
      output: "3 passed",
    });
    expect(summary.kind).toBe("bash");
    expect(summary.command).toBe("bun test retry.test.ts");
    expect(summary.output).toContain("3 passed");
    expect(summary.omittedLines).toBe(0);
  });

  it("reports lines a result left out, so the row can hand it to the full card", () => {
    const summary = readerToolSummary({
      ...toolOf("bash-2"),
      name: "bash",
      output: Array.from({ length: 12 }, (_value, index) => `line ${index}`).join("\n"),
    });
    expect(summary.omittedLines).toBe(2);
    expect(summary.output).toContain("line 11");
  });
});

describe("groupTranscriptItems", () => {
  it("collapses a consecutive tool run into one block", () => {
    const blocks = groupTranscriptItems([tool("a"), tool("b"), tool("c")]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "tools" });
    expect(
      blocks[0]!.kind === "tools" && blocks[0].items.map((item) => item.id),
    ).toEqual(["a", "b", "c"]);
  });

  it("caps how many tool cards one virtual row renders", () => {
    const blocks = groupTranscriptItems(
      Array.from({ length: 61 }, (_value, index) => tool(`t${index}`)),
    );
    expect(blocks.map((block) => block.kind === "tools" && block.items.length)).toEqual([
      20, 20, 20, 1,
    ]);
    const ids = blocks.flatMap((block) =>
      block.kind === "tools" ? block.items.map((entry) => entry.id) : [],
    );
    expect(ids).toEqual(Array.from({ length: 61 }, (_value, index) => `t${index}`));
  });

  it("starts a new run after a non-tool item interrupts it", () => {
    const blocks = groupTranscriptItems([tool("a"), message, tool("b")]);
    expect(blocks.map((block) => block.kind)).toEqual([
      "tools",
      "item",
      "tools",
    ]);
  });

  it("keeps non-tool items unwrapped and in order", () => {
    expect(groupTranscriptItems([message, notice])).toEqual([
      { kind: "item", id: message.id, item: message },
      { kind: "item", id: notice.id, item: notice },
    ]);
  });
});

describe("searchTranscriptItems", () => {
  it("matches message content case-insensitively", () => {
    const items = [
      { ...message, id: "m1", content: "Check the Gajae README" },
      { ...message, id: "m2", content: "unrelated" },
    ];
    expect(searchTranscriptItems(items, "gajae")).toEqual(["m1"]);
  });

  it("matches tool description, command, output, and target path", () => {
    const byDescription = { ...tool("a"), description: "find the config file" };
    const byCommand = { ...tool("b"), command: "grep -rn TODO src" };
    const byOutput = { ...tool("c"), output: "3 matches found" };
    const byPath = { ...tool("d"), targetPath: "src/App.tsx" };
    expect(searchTranscriptItems([byDescription], "config")).toEqual(["a"]);
    expect(searchTranscriptItems([byCommand], "TODO")).toEqual(["b"]);
    expect(searchTranscriptItems([byOutput], "matches")).toEqual(["c"]);
    expect(searchTranscriptItems([byPath], "App.tsx")).toEqual(["d"]);
  });

  it("returns no matches for an empty or blank query", () => {
    expect(searchTranscriptItems([message], "")).toEqual([]);
    expect(searchTranscriptItems([message], "   ")).toEqual([]);
  });

  it("preserves transcript order across mixed item kinds", () => {
    const items = [
      { ...message, id: "m1", content: "needle one" },
      tool("t1"),
      { ...message, id: "m2", content: "needle two" },
    ];
    expect(searchTranscriptItems(items, "needle")).toEqual(["m1", "m2"]);
  });
});

describe("lastUserRequestContent", () => {
  it("returns the raw content of the most recent user message", () => {
    const items = [
      { ...message, id: "m1", role: "user" as const, content: "first" },
      { ...message, id: "m2", role: "assistant" as const, content: "reply" },
      { ...message, id: "m3", role: "user" as const, content: "second, with markup" },
    ];
    expect(lastUserRequestContent(items)).toBe("second, with markup");
  });

  it("returns undefined when there is no user message", () => {
    expect(lastUserRequestContent([message, notice])).toBeUndefined();
  });
});

describe("pendingToolApprovals", () => {
  it("keeps only approval-required tool calls, in transcript order", () => {
    const approvalA = { ...tool("a"), status: "approval-required" as const };
    const approvalB = { ...tool("b"), status: "approval-required" as const };
    const items = [tool("running"), approvalA, message, approvalB];
    expect(pendingToolApprovals(items).map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("returns an empty list when nothing is waiting", () => {
    expect(pendingToolApprovals([tool("a"), message])).toEqual([]);
  });
});

describe("turnStartBlockIds", () => {
  const userMessage: TranscriptItem = { ...message, id: "user-1", role: "user" };

  it("marks a user message block as a turn start", () => {
    const blocks = groupTranscriptItems([userMessage, message, tool("a")]);
    const starts = turnStartBlockIds(blocks);
    expect(starts.has(blocks[0]!.id)).toBe(true);
    expect(starts.has(blocks[1]!.id)).toBe(false);
    expect(starts.has(blocks[2]!.id)).toBe(false);
  });

  it("does not mark an assistant message, notice, or tool-run block", () => {
    const blocks = groupTranscriptItems([message, notice, tool("a")]);
    expect(turnStartBlockIds(blocks).size).toBe(0);
  });
});

describe("withoutStatusLineWork", () => {
  const running = { status: "running" as const };
  const ask = (id: string): TranscriptItem => ({
    ...message,
    id,
    role: "user",
    content: `ask ${id}`,
  });

  it("drops the row the status line already covers, and keeps the ones it cannot", () => {
    const plain = resolveTurnProgress([ask("u1")], running, "s", undefined, 1_000);
    expect(plain.progress?.work.kind).toBe("thinking");
    expect(withoutStatusLineWork(plain.progress)).toBeNull();

    const queued = resolveTurnProgress([ask("u1"), ask("u2")], running, "s", plain.stored, 2_000);
    expect(withoutStatusLineWork(queued.progress)).toBe(queued.progress);

    const retrying = resolveTurnProgress([ask("u1")], { ...running, retrying: true }, "s", undefined, 1_000);
    expect(retrying.progress?.work.label).toBe("모델 오류");
    expect(withoutStatusLineWork(retrying.progress)).toBe(retrying.progress);

    const done = resolveTurnProgress([ask("u1")], { status: "idle" }, "s", plain.stored, 3_000);
    expect(done.progress?.work.kind).toBe("done");
    expect(withoutStatusLineWork(done.progress)).toBe(done.progress);
  });
});

describe("foldCoversBlock", () => {
  const items: TranscriptItem[] = [
    { ...message, id: "u1", role: "user" },
    tool("t1"),
    tool("t2"),
    { ...message, id: "a1" },
  ];
  const fold = { id: "u1", start: 1, end: 3, minutes: 1, failedCount: 0, deniedCount: 0 };

  it("catches the rows a fold would collapse", () => {
    expect(foldCoversBlock(fold, "t1", items)).toBe(true);
    expect(foldCoversBlock(fold, "tools-t1", items)).toBe(true);
    expect(foldCoversBlock(fold, "t2", items)).toBe(true);
  });

  it("leaves the prompt, the answer, and the rest of the turn alone", () => {
    expect(foldCoversBlock(fold, "u1", items)).toBe(false);
    expect(foldCoversBlock(fold, "a1", items)).toBe(false);
    expect(foldCoversBlock(fold, "tools-a1", items)).toBe(false);
  });
});

describe("isNearTranscriptBottom", () => {
  it("follows only while the viewport remains near the latest content", () => {
    expect(isNearTranscriptBottom(1_000, 552, 400)).toBe(false);
    expect(isNearTranscriptBottom(1_000, 553, 400)).toBe(true);
    expect(isNearTranscriptBottom(1_000, 600, 400)).toBe(true);
  });
});

describe("shouldFollowTranscript", () => {
  const clientHeight = 477;
  const scrollHeight = 168_000;
  const at = (px: number, scrolledAway: boolean) =>
    shouldFollowTranscript(
      scrollHeight,
      scrollHeight - clientHeight - px,
      clientHeight,
      scrolledAway,
    );

  it("leaves a small deliberate scroll up alone", () => {
    expect(at(109, true)).toBe(false);
    expect(at(40, true)).toBe(false);
    expect(at(TRANSCRIPT_BOTTOM_EPSILON_PX + 1, true)).toBe(false);
    expect(at(TRANSCRIPT_BOTTOM_EPSILON_PX, true)).toBe(true);
  });

  it("still absorbs the estimation error from unmounted rows", () => {
    expect(at(200, false)).toBe(true);
    expect(at(158, false)).toBe(true);
    expect(at(0, false)).toBe(true);
  });

  it("resumes following once the view is back at the bottom", () => {
    expect(at(0, true)).toBe(true);
    expect(at(1, true)).toBe(true);
  });

  it("keeps a genuine scroll away from following", () => {
    expect(at(2_000, false)).toBe(false);
    expect(at(478, false)).toBe(false);
    expect(at(400, true)).toBe(false);
  });
});

describe("transcriptScrollIntent", () => {
  it("reverses an upward scroll intent as soon as the user heads back down", () => {
    expect(transcriptScrollIntent(true, 109)).toBe(false);
    expect(transcriptScrollIntent(true, 1)).toBe(false);
  });

  it("marks upward input as leaving the latest content", () => {
    expect(transcriptScrollIntent(false, -109)).toBe(true);
    expect(transcriptScrollIntent(false, -1)).toBe(true);
  });

  it("does not invent a direction for a zero-delta wheel event", () => {
    expect(transcriptScrollIntent(true, 0)).toBe(true);
    expect(transcriptScrollIntent(false, 0)).toBe(false);
  });
});

describe("initialSessionId", () => {
  it("opens unread activity before a stale empty selection", () => {
    expect(
      initialSessionId(
        [
          { id: "empty", unread: false, title: "새 Gajae 세션" },
          { id: "active", unread: true, title: "Gajae" },
        ],
        "empty",
      ),
    ).toBe("active");
  });

  it("preserves the current selection when no session has unread activity", () => {
    expect(
      initialSessionId(
        [
          { id: "first", unread: false },
          { id: "current", unread: false },
        ],
        "current",
      ),
    ).toBe("current");
  });

  it("replaces a stale empty draft with a populated named session", () => {
    expect(
      initialSessionId(
        [
          { id: "empty", unread: false, title: "새 Gajae 세션" },
          { id: "populated", unread: false, title: "Gajae" },
        ],
        "empty",
      ),
    ).toBe("populated");
  });
});

describe("mergeDiscoveredSessions", () => {
  const session = (id: string, status: string, unread = false) => ({
    id,
    status,
    unread,
  });

  it("adds newly discovered CLI sessions while keeping live local state", () => {
    expect(
      mergeDiscoveredSessions(
        [{ ...session("open", "running"), model: "opus" }],
        [
          { ...session("open", "idle"), model: undefined },
          { ...session("cli-new", "idle"), model: undefined },
        ],
      ),
    ).toEqual([
      { ...session("open", "idle"), model: "opus" },
      { ...session("cli-new", "idle"), model: undefined },
    ]);
  });

  it("keeps a row that appeared after the listing began, which the listing could not know", () => {
    const listedSince = 1_000;
    expect(
      mergeDiscoveredSessions(
        [
          { ...session("created-later", "idle"), updatedAtMs: 1_500 },
          { ...session("gone", "idle"), updatedAtMs: 500 },
        ],
        [],
        null,
        listedSince,
      ).map((entry) => entry.id),
    ).toEqual(["created-later"]);
  });

  it("keeps the focused session when a refresh momentarily misses it", () => {
    expect(
      mergeDiscoveredSessions(
        [session("open", "running"), session("other", "idle")],
        [session("other", "idle")],
        "open",
      ).map((entry) => entry.id),
    ).toEqual(["open", "other"]);
  });

  it("still removes an unfocused session that discovery stopped reporting", () => {
    expect(
      mergeDiscoveredSessions(
        [session("gone", "idle"), session("open", "running")],
        [session("open", "idle")],
        "open",
      ).map((entry) => entry.id),
    ).toEqual(["open"]);
  });

  it("takes the status discovery derived from the transcript", () => {
    expect(
      mergeDiscoveredSessions(
        [session("a", "idle")],
        [session("a", "running")],
      ).map((entry) => entry.status),
    ).toEqual(["running"]);
  });

  it("does not let an older discovery response replace a newer live status", () => {
    expect(
      mergeDiscoveredSessions(
        [{ ...session("open", "running"), runRevision: 2 }],
        [{ ...session("open", "idle"), runRevision: 1 }],
      )[0],
    ).toMatchObject({ status: "running", runRevision: 2 });
    expect(
      mergeDiscoveredSessions(
        [{ ...session("open", "idle"), runRevision: 1 }],
        [{ ...session("open", "running"), runRevision: 2 }],
      )[0],
    ).toMatchObject({ status: "running", runRevision: 2 });
  });

  it("refuses a discovered run state older than the live revision", () => {
    expect(discoveryRevisionIsFresh(2, 1)).toBe(false);
    expect(discoveryRevisionIsFresh(2, 2)).toBe(true);
    expect(discoveryRevisionIsFresh(2, 3)).toBe(true);
    expect(discoveryRevisionIsFresh(undefined, 0)).toBe(true);
  });

  it("takes a settled status over a stale running row", () => {
    expect(
      mergeDiscoveredSessions(
        [session("a", "running")],
        [session("a", "idle")],
      ).map((entry) => entry.status),
    ).toEqual(["idle"]);
  });

  it("holds row order steady when discovery reranks by activity", () => {
    expect(
      mergeDiscoveredSessions(
        [session("a", "idle"), session("b", "idle"), session("c", "idle")],
        [session("c", "idle"), session("a", "idle"), session("b", "idle")],
      ).map((entry) => entry.id),
    ).toEqual(["a", "b", "c"]);
  });

  it("keeps a session that is still being created locally", () => {
    expect(
      mergeDiscoveredSessions(
        [session("draft-1", "starting")],
        [session("kept", "idle")],
      ).map((entry) => entry.id),
    ).toEqual(["draft-1", "kept"]);
  });

  it("removes a session discovery no longer reports", () => {
    expect(
      mergeDiscoveredSessions(
        [session("closed", "idle"), session("kept", "idle")],
        [session("kept", "idle")],
      ).map((entry) => entry.id),
    ).toEqual(["kept"]);
  });

  it("preserves array and session object references when nothing changed", () => {
    const first: ReturnType<typeof session> & { runRevision: number; model?: string; liveStatus?: { phase: string } } = {
      ...session("a", "idle"),
      runRevision: 3,
      model: "opus",
      liveStatus: { phase: "idle" },
    };
    const second: ReturnType<typeof session> & { runRevision: number; model?: string; liveStatus?: { phase: string } } = {
      ...session("b", "running"),
      runRevision: 5,
      model: "sonnet",
    };
    const current = [first, second];

    const unchanged = mergeDiscoveredSessions(current, [
      {
        ...session("b", "idle"),
        runRevision: 4,
        model: undefined,
      },
      {
        ...session("a", "idle"),
        runRevision: 3,
        model: undefined,
        liveStatus: { phase: "idle" },
      },
    ]);

    expect(unchanged).toBe(current);
    expect(unchanged[0]).toBe(first);
    expect(unchanged[1]).toBe(second);
  });

  it("reuses unchanged session references while updating only changed or added sessions", () => {
    const first = { ...session("a", "idle"), runRevision: 1 };
    const second = { ...session("b", "idle"), runRevision: 1 };
    const current = [first, second];

    const updatedStatus = mergeDiscoveredSessions(current, [
      { ...session("a", "idle"), runRevision: 1 },
      { ...session("b", "running"), runRevision: 2 },
    ]);

    expect(updatedStatus).not.toBe(current);
    expect(updatedStatus[0]).toBe(first);
    expect(updatedStatus[1]).not.toBe(second);
    expect(updatedStatus[1]).toEqual({
      ...session("b", "running"),
      runRevision: 2,
    });

    const addedField = mergeDiscoveredSessions(current, [
      { ...session("a", "idle"), runRevision: 1, extra: "yes" } as typeof first,
      { ...session("b", "idle"), runRevision: 1 },
    ]);

    expect(addedField).not.toBe(current);
    expect(addedField[0]).not.toBe(first);
    expect(addedField[0]).toMatchObject({ id: "a", extra: "yes" });
    expect(addedField[1]).toBe(second);
  });
});

describe("selectionAfterFirstList", () => {
  it("keeps a session the user opened before the first list answered without it", () => {
    const late = [{ id: "gjc-1", unread: true, title: "old" }];
    expect(selectionAfterFirstList(late, "omp-new", [{ id: "omp-new" }])).toBe("omp-new");
    expect(selectionAfterFirstList(late, null, [])).toBe("gjc-1");
    expect(selectionAfterFirstList(late, "gone", [])).toBe("gjc-1");
  });
});
