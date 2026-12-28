import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, TranscriptItem } from "../../shared/agent-contract";
import { mergeTranscriptTail } from "../transcript-pages";
import { TerminalTranscripts, lastTranscriptCwd, type TranscriptChunk, type TranscriptLocation } from "./terminal-agent-transcripts";

function claudeLine(uuid: string, text: string): string {
  return (
    JSON.stringify({
      type: "user",
      uuid,
      timestamp: "2026-12-16T00:00:00.000Z",
      message: { role: "user", content: text },
    }) + "\n"
  );
}

describe("TerminalTranscripts LRU retention", () => {
  it("evicts oldest unwatched sessions beyond the cap and reloads them on revisit", async () => {
    const files = new Map<string, string>([
      ["s1", claudeLine("u1", "first")],
      ["s2", claudeLine("u2", "second")],
      ["s3", claudeLine("u3", "third")],
      ["s4", claudeLine("u4", "fourth")],
    ]);
    const reads: string[] = [];
    const read = vi.fn(
      async (location: TranscriptLocation, offset: number, limit: number): Promise<TranscriptChunk | undefined> => {
        const path = "path" in location ? location.path : "";
        const content = files.get(path);
        if (content === undefined) return undefined;
        if (limit === 0) {
          return { path, size: content.length, identity: `id:${path}`, text: "", consumed: 0, read: 0 };
        }
        reads.push(path);
        const slice = content.slice(offset, offset + limit);
        return {
          path,
          size: content.length,
          identity: `id:${path}`,
          text: slice,
          consumed: slice.length,
          read: slice.length,
        };
      },
    );
    const transcripts = new TerminalTranscripts({
      locate: async (sessionId) => ({ format: "claude", path: sessionId }),
      read,
      emit: () => undefined,
      maxRetainedUnwatched: 2,
    });

    await transcripts.page("s1");
    await transcripts.page("s2");
    await transcripts.page("s3");
    expect(reads).toEqual(["s1", "s2", "s3"]);

    await transcripts.page("s2");
    expect(reads).toEqual(["s1", "s2", "s3"]);

    await transcripts.page("s4");
    expect(reads).toEqual(["s1", "s2", "s3", "s4"]);

    const reloaded = await transcripts.page("s1");
    expect(reloaded.items).toEqual([expect.objectContaining({ kind: "message", content: "first" })]);
    expect(reads).toEqual(["s1", "s2", "s3", "s4", "s1"]);

    transcripts.dispose();
  });

  it("never evicts actively watched sessions", async () => {
    const content = claudeLine("u1", "watched");
    let contentReads = 0;
    const transcripts = new TerminalTranscripts({
      locate: async (sessionId) => ({ format: "claude", path: sessionId }),
      read: async (location, offset, limit) => {
        const path = "path" in location ? location.path : "";
        if (limit === 0) return { path, size: content.length, identity: `id:${path}`, text: "", consumed: 0, read: 0 };
        if (path === "s1") contentReads += 1;
        const slice = content.slice(offset, offset + limit);
        return { path, size: content.length, identity: `id:${path}`, text: slice, consumed: slice.length, read: slice.length };
      },
      emit: () => undefined,
      maxRetainedUnwatched: 1,
      pollMs: 60_000,
    });

    transcripts.watch(["s1"]);
    await transcripts.page("s1");
    await transcripts.page("s2");
    await transcripts.page("s3");
    await transcripts.page("s1");
    expect(contentReads).toBe(1);

    transcripts.dispose();
  });

  it("delegates parsing to syncNative when provided and notifies forgetNative on eviction", async () => {
    const read = vi.fn();
    const forgot: string[] = [];
    const syncNative = vi.fn(async (sessionId: string) => ({
      changed: true,
      revision: `rev:${sessionId}:1`,
      items: [
        {
          id: `${sessionId}:u1`,
          kind: "message" as const,
          sessionId,
          role: "user" as const,
          content: `rust-${sessionId}`,
          createdAt: "10:00",
          streaming: false,
        },
      ],
    }));
    const transcripts = new TerminalTranscripts({
      locate: async (sessionId) => ({ format: "omp", path: `/home/u/.omp/agent/sessions/w/${sessionId}.jsonl` }),
      read,
      syncNative,
      forgetNative: (sessionId) => forgot.push(sessionId),
      emit: () => undefined,
      maxRetainedUnwatched: 1,
    });

    const p1 = await transcripts.page("s1");
    expect(p1.items).toEqual([expect.objectContaining({ content: "rust-s1" })]);
    expect(read).not.toHaveBeenCalled();

    await transcripts.page("s2");
    expect(forgot).toEqual(["s1"]);
    expect(syncNative).toHaveBeenCalledTimes(2);

    transcripts.dispose();
    expect(forgot).toEqual(["s1", "s2"]);
  });

  it("passes on the working folder the native sync reports", async () => {
    const seen: Array<[string, string]> = [];
    const transcripts = new TerminalTranscripts({
      locate: async () => ({ format: "claude", path: "/home/u/.claude/projects/w/s.jsonl" }),
      read: vi.fn(),
      syncNative: async () => ({ changed: true, revision: "r1", items: [], cwd: "/w/app" }),
      emit: () => undefined,
      onDirectory: (sessionId, cwd) => seen.push([sessionId, cwd]),
    });
    await transcripts.page("s1");
    expect(seen).toEqual([["s1", "/w/app"]]);
    transcripts.dispose();
  });
});

describe("lastTranscriptCwd", () => {
  it("takes the last main-thread cwd and skips side chains and lines without one", () => {
    const text = [
      JSON.stringify({ type: "user", cwd: "/w" }),
      JSON.stringify({ type: "user", cwd: "/w/app \"x\"" }),
      JSON.stringify({ type: "user", isSidechain: true, cwd: "/elsewhere" }),
      JSON.stringify({ type: "summary" }),
    ].join("\n");
    expect(lastTranscriptCwd(text)).toBe('/w/app "x"');
    expect(lastTranscriptCwd(JSON.stringify({ type: "user" }))).toBeUndefined();
  });
});

describe("TerminalTranscripts codex rollouts", () => {
  it("reads a rollout with the codex parser", async () => {
    const line = (type: string, payload: unknown) =>
      JSON.stringify({ timestamp: "2026-12-16T00:00:00.000Z", type, payload }) + "\n";
    const content =
      line("event_msg", {
        type: "item_completed",
        item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "do it", text_elements: [] }] },
      }) +
      line("response_item", {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "output_text", text: "done" }],
      });
    const transcripts = new TerminalTranscripts({
      locate: async () => ({ format: "codex", path: "/rollout.jsonl" }),
      read: async (_location, offset, limit) => {
        const text = content.slice(offset, offset + limit);
        return { path: "/rollout.jsonl", size: content.length, identity: "1", text, consumed: text.length, read: text.length };
      },
      emit: () => undefined,
    });

    const items = await transcripts.items("s1");

    expect(items.map((item) => (item.kind === "message" ? [item.role, item.content] : [item.kind]))).toEqual([
      ["user", "do it"],
      ["assistant", "done"],
    ]);
  });
});

describe("TerminalTranscripts incremental IPC, batching, and per-session polling", () => {
  it("passes sinceRevision, applies delta upserts and removals, and batches multi-item updates", async () => {
    const events: unknown[] = [];
    const seenRevisions: Array<string | undefined> = [];
    let step = 0;
    const msg = (id: string, role: "user" | "assistant", content: string) => ({
      id,
      kind: "message" as const,
      sessionId: "s1",
      role,
      content,
      createdAt: "10:00",
      streaming: false,
    });
    const transcripts = new TerminalTranscripts({
      locate: async () => ({ format: "claude", path: "/home/u/.claude/projects/w/s1.jsonl" }),
      read: vi.fn(),
      syncNative: async (_sessionId, _location, sinceRevision) => {
        seenRevisions.push(sinceRevision);
        step += 1;
        if (step === 1) {
          return { changed: true, revision: "r1", items: [msg("s1:u1", "user", "hi")] };
        }
        if (step === 2) {
          return {
            changed: true,
            revision: "r2",
            delta: true,
            upserts: [msg("s1:a1", "assistant", "one"), msg("s1:a2", "assistant", "two")],
            removedIds: [],
          };
        }
        if (step === 3) {
          return {
            changed: true,
            revision: "r3",
            delta: true,
            upserts: [msg("s1:a2", "assistant", "two-updated")],
            removedIds: [],
          };
        }
        return {
          changed: true,
          revision: "r4",
          delta: true,
          upserts: [],
          removedIds: ["s1:a1"],
        };
      },
      emit: (event) => events.push(event),
    });

    await transcripts.page("s1");
    expect(seenRevisions).toEqual([undefined]);

    const afterBatch = await transcripts.items("s1");
    expect(seenRevisions).toEqual([undefined, "r1"]);
    expect(afterBatch.map((item) => item.id)).toEqual(["s1:u1", "s1:a1", "s1:a2"]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "transcript.synced",
      sessionId: "s1",
      revision: "r2#0",
    });

    events.length = 0;
    const afterSingle = await transcripts.items("s1");
    expect(seenRevisions).toEqual([undefined, "r1", "r2"]);
    expect(afterSingle[2]).toMatchObject({ id: "s1:a2", content: "two-updated" });
    expect(events).toEqual([
      expect.objectContaining({
        type: "transcript.appended",
        item: expect.objectContaining({ id: "s1:a2", content: "two-updated" }),
        revision: "r3#0",
      }),
    ]);

    events.length = 0;
    const afterRemoval = await transcripts.items("s1");
    expect(afterRemoval.map((item) => item.id)).toEqual(["s1:u1", "s1:a2"]);
    expect(events).toEqual([{ type: "transcript.invalidated", sessionId: "s1" }]);

    transcripts.dispose();
  });

  it("keeps an already shown row at the head of every multi-row sync, also when old rows were trimmed", async () => {
    const msg = (id: number) => ({
      id: `s1:a${id}`,
      kind: "message" as const,
      sessionId: "s1",
      role: "assistant" as const,
      content: `row ${id}`,
      createdAt: "10:00",
      streaming: false,
    });
    const steps = [
      { changed: true, revision: "r1", items: [msg(1), msg(2), msg(3)] },
      { changed: true, revision: "r2", delta: true, upserts: [msg(4), msg(5)], removedIds: [] },
      { changed: true, revision: "r3", delta: true, upserts: [msg(6), msg(7)], removedIds: ["s1:a1", "s1:a2"] },
      { changed: true, revision: "r4", delta: true, upserts: [msg(8)], removedIds: ["s1:a3"] },
      { changed: true, revision: "r5", delta: true, upserts: [], removedIds: ["s1:a6"] },
    ];
    const events: AgentEvent[] = [];
    const transcripts = new TerminalTranscripts({
      locate: async () => ({ format: "claude", path: "/home/u/.claude/projects/w/s1.jsonl" }),
      read: vi.fn(),
      syncNative: async () => steps.shift(),
      emit: (event) => events.push(event),
    });
    let shown: TranscriptItem[] = (await transcripts.page("s1")).items;
    for (const expected of ["transcript.synced", "transcript.synced", "transcript.appended", "transcript.invalidated"]) {
      events.length = 0;
      await transcripts.items("s1");
      expect(events.map((event) => event.type)).toEqual([expected]);
      const event = events[0]!;
      if (event.type === "transcript.synced") shown = mergeTranscriptTail(shown, event.items);
      if (event.type === "transcript.appended") shown = [...shown, event.item];
    }
    expect(shown.map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((id) => `s1:a${id}`));
    transcripts.dispose();
  });

  it("backs off idle sessions independently from active sessions", async () => {
    vi.useFakeTimers();
    try {
      const counts = new Map<string, number>([
        ["active", 0],
        ["idle", 0],
      ]);
      let activeSeq = 0;
      const transcripts = new TerminalTranscripts({
        locate: async (sessionId) => ({ format: "claude", path: `/home/u/.claude/projects/w/${sessionId}.jsonl` }),
        read: vi.fn(),
        syncNative: async (sessionId) => {
          counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
          if (sessionId === "active") {
            activeSeq += 1;
            return {
              changed: true,
              revision: `r-${activeSeq}`,
              delta: activeSeq > 1,
              ...(activeSeq === 1 ? { items: [] } : { upserts: [], removedIds: [] }),
            };
          }
          return { changed: false, revision: "idle-r1" };
        },
        emit: () => undefined,
        pollMs: 100,
      });

      transcripts.watch(["active", "idle"]);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(counts.get("active")).toBeGreaterThanOrEqual(8);
      expect(counts.get("idle")).toBeLessThanOrEqual(4);
      transcripts.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs multiple due sessions with bounded concurrency", async () => {
    vi.useFakeTimers();
    try {
      let inFlight = 0;
      let peakInFlight = 0;
      const completed: string[] = [];
      const transcripts = new TerminalTranscripts({
        locate: async (sessionId) => ({ format: "claude", path: `/home/u/.claude/projects/w/${sessionId}.jsonl` }),
        read: vi.fn(),
        syncNative: async (sessionId) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
          completed.push(sessionId);
          return { changed: false, revision: `${sessionId}:r1` };
        },
        emit: () => undefined,
        pollMs: 50,
        maxSyncConcurrency: 2,
      });

      transcripts.watch(["s1", "s2", "s3", "s4", "s5", "s6"]);
      await vi.advanceTimersByTimeAsync(120);

      expect(completed.sort()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
      expect(peakInFlight).toBe(2);
      transcripts.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
