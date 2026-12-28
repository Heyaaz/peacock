import { describe, expect, it, vi } from "vitest";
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
