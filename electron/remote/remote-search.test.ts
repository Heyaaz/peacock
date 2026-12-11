import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import type { GlobalSearchResult } from "../../shared/productivity-ipc.js";
import type { SessionSearchHit } from "../../shared/session-search.js";
import { readQueryParams, remoteSearch, takesReadQuery } from "./remote-search.js";

/**
 * A phone's search (design M6): rows of hidden or unlisted sessions are dropped before the answer
 * is cut to the phone's limit, and the query string carries only what each read takes.
 */

const session = (id: string): AgentSession => ({ id, title: id, workspace: "/w", runtime: "gjc", status: "idle" }) as AgentSession;

const row = (sessionId: string, index: number): GlobalSearchResult => ({
  sessionId,
  itemId: `${sessionId}-${index}`,
  sessionTitle: sessionId,
  workspace: "/w",
  kind: "message",
  displayText: "words",
  snippet: "words",
});

const hit = (sessionId: string): SessionSearchHit => ({
  sessionId,
  sessionTitle: sessionId,
  workspace: "/w",
  field: "title",
  preview: { before: "", match: "w", after: "" },
});

describe("remoteSearch", () => {
  const host = {
    listSessions: async () => [session("seen"), session("shell")],
    hiddenFromRemote: (sessionId: string) => sessionId === "shell",
  };

  it("filters out hidden and unlisted sessions before it applies the limit", async () => {
    // the newest rows all belong to sessions a phone cannot see
    const rows = [
      ...Array.from({ length: 30 }, (_, index) => row("shell", index)),
      ...Array.from({ length: 30 }, (_, index) => row("deleted", index)),
      ...Array.from({ length: 5 }, (_, index) => row("seen", index)),
    ];
    const source = { searchTranscripts: vi.fn(async () => rows), searchSessions: vi.fn(async () => []) };
    const result = await remoteSearch(host, source, "words", "transcripts", 3);
    expect(result).toEqual([row("seen", 0), row("seen", 1), row("seen", 2)]);
    // asked for more than the phone wants, so the visible rows are still reached
    expect(source.searchTranscripts).toHaveBeenCalledWith("words", 100);
  });

  it("filters session hits the same way", async () => {
    const source = {
      searchTranscripts: vi.fn(async () => []),
      searchSessions: vi.fn(async () => [hit("shell"), hit("gone"), hit("seen")]),
    };
    await expect(remoteSearch(host, source, "w", "sessions", 20)).resolves.toEqual([hit("seen")]);
    expect(source.searchSessions).toHaveBeenCalledWith("w", 50);
  });
});

describe("readQueryParams", () => {
  const query = (text: string) => new URLSearchParams(text);

  it("reads a search's words, scope and limit, the limit capped per scope", () => {
    expect(readQueryParams("search", query("q=%20hello%20&scope=transcripts"))).toEqual({ query: "hello", scope: "transcripts", limit: 40 });
    expect(readQueryParams("search", query("q=a&scope=sessions&limit=500"))).toEqual({ query: "a", scope: "sessions", limit: 20 });
    expect(readQueryParams("search", query("q=a&scope=sessions&limit=3"))).toEqual({ query: "a", scope: "sessions", limit: 3 });
  });

  it.each([
    ["scope=transcripts", "A search needs words"],
    ["q=%20&scope=transcripts", "A search needs words"],
    [`q=${"가".repeat(201)}&scope=transcripts`, "too long"],
    ["q=a&scope=files", "scope is invalid"],
    ["q=a", "scope is invalid"],
    ["q=a&scope=sessions&limit=0", "limit is invalid"],
    ["q=a&scope=sessions&limit=1.5", "limit is invalid"],
    ["q=a&scope=sessions&limit=many", "limit is invalid"],
    ["q=a&q=b&scope=sessions", "only be specified once"],
    ["q=a&scope=sessions&sessionId=x", "Unknown query parameter"],
  ])("refuses a search of %j", (text, message) => {
    expect(() => readQueryParams("search", query(text))).toThrow(message);
  });

  it("takes only a path for a file read, and nothing for the @ list", () => {
    expect(readQueryParams("session-files", query(""))).toEqual({});
    expect(readQueryParams("session-file", query("path=src%2Fa.ts"))).toEqual({ path: "src/a.ts" });
    expect(() => readQueryParams("session-file", query("path=a&path=b"))).toThrow("only be specified once");
    expect(() => readQueryParams("session-files", query("root=/"))).toThrow("Unknown query parameter");
    expect(() => readQueryParams("workspace-files", query("path=a"))).toThrow("Unknown query parameter");
  });

  it("is used only by the file and search reads", () => {
    expect(["workspace-files", "session-files", "session-file", "search"].every((op) => takesReadQuery(op as never))).toBe(true);
    expect(takesReadQuery("transcript-page")).toBe(false);
    expect(takesReadQuery("state")).toBe(false);
  });
});
