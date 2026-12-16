import { describe, expect, it, vi } from "vitest";
import { TerminalTranscripts, type TranscriptChunk, type TranscriptLocation } from "./terminal-agent-transcripts";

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
});
