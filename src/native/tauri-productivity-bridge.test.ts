import { describe, expect, it, vi } from "vitest";
import type { AgentSession, TranscriptItem } from "../../shared/agent-contract";
import { createTauriProductivityBridge } from "./tauri-productivity-bridge";

function session(id: string, title: string, updatedAtMs: number): AgentSession {
  return {
    id,
    title,
    subtitle: "",
    workspace: "/work/project",
    runtime: "omp-rpc",
    status: "idle",
    runRevision: 0,
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
    approvalChannel: true,
    agentKind: "omp",
    surfaces: ["chat"],
    capabilities: {
      send: true,
      cancel: true,
      approvals: true,
      questions: true,
      goal: true,
      compact: true,
      sideQuestion: true,
      suggestion: true,
      modelConfig: true,
      thinking: true,
      fork: true,
      git: true,
      attachments: true,
      streaming: true,
      contextBreakdown: true,
      subagentControl: true,
      queueEdit: true,
      runtimeModes: true,
      exportHtml: true,
      sessionTree: true,
      userShell: true,
    },
  };
}

const message = (sessionId: string, id: string, role: "user" | "assistant", content: string): TranscriptItem => ({
  id,
  kind: "message",
  sessionId,
  role,
  content,
  createdAt: "",
});

describe("createTauriProductivityBridge", () => {
  it("searches loaded and stored transcripts", async () => {
    const loaded = session("s1", "Loaded chat", 2);
    const stored = session("s2", "Stored chat", 1);
    const readSessionText = vi.fn(async () => ({
      title: "Stored chat",
      items: [{ itemId: "history-0", role: "user", text: "deploy pipeline question" }],
    }));
    const bridge = createTauriProductivityBridge(
      {
        listSessions: async () => [loaded, stored],
        getTranscript: async (id) => (id === "s1" ? [message("s1", "m1", "user", "fix the login bug")] : []),
        sessionSource: (id) =>
          id === "s1"
            ? { loaded: [message("s1", "m1", "user", "fix the login bug")] }
            : { loaded: [], sessionFile: "/Users/test/.omp/agent/sessions/a.jsonl" },
      },
      { readSessionText },
    );
    const hits = await bridge.searchTranscripts("login");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: "s1", itemId: "m1", sessionTitle: "Loaded chat" });
    expect(hits[0]!.snippet).toContain("login");

    const storedHits = await bridge.searchTranscripts("pipeline");
    expect(storedHits).toHaveLength(1);
    expect(storedHits[0]).toMatchObject({ sessionId: "s2", itemId: "history-0" });
    expect(readSessionText).toHaveBeenCalledWith("/Users/test/.omp/agent/sessions/a.jsonl");

    const sessionHits = await bridge.searchSessions("pipeline");
    expect(sessionHits[0]).toMatchObject({ sessionId: "s2", field: "firstMessage" });
  });

  it("rebuilds the index and previews links", async () => {
    let title = "First title";
    const bridge = createTauriProductivityBridge(
      {
        listSessions: async () => [session("s1", title, 1)],
        getTranscript: async () => [message("s1", "m1", "user", "hello")],
        sessionSource: () => ({ loaded: [message("s1", "m1", "user", "hello")] }),
      },
      {
        previewLink: async (url) => ({ url, title: "Example", description: "Desc", siteName: "example.com" }),
      },
    );
    expect(await bridge.searchSessions("first")).toHaveLength(1);
    title = "Second title";
    await bridge.rebuildSearch();
    expect(await bridge.searchSessions("second")).toHaveLength(1);
    await expect(bridge.previewLink("https://example.com")).resolves.toMatchObject({ title: "Example" });
  });

  it("rejects malformed link input without asking the native side", async () => {
    const previewLink = vi.fn(async (url: string) => ({ url, title: "t", description: "", siteName: "s" }));
    const bridge = createTauriProductivityBridge(
      { listSessions: async () => [], getTranscript: async () => [] },
      { previewLink },
    );
    await expect(bridge.previewLink("")).rejects.toThrow("Invalid URL");
    await expect(bridge.previewLink("https://example.com/" + "a".repeat(2048))).rejects.toThrow("Invalid URL");
    await expect(bridge.previewLink(42 as unknown as string)).rejects.toThrow("Invalid URL");
    expect(previewLink).not.toHaveBeenCalled();
  });

  it("answers a repeated link from its cache and keeps at most 128 previews", async () => {
    const previewLink = vi.fn(async (url: string) => ({ url, title: "Title " + url, description: "", siteName: "s" }));
    const bridge = createTauriProductivityBridge(
      { listSessions: async () => [], getTranscript: async () => [] },
      { previewLink },
    );
    const first = await bridge.previewLink("https://example.com/a");
    expect(await bridge.previewLink("https://example.com/a")).toBe(first);
    expect(previewLink).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 128; index += 1) await bridge.previewLink("https://example.com/p" + index);
    expect(previewLink).toHaveBeenCalledTimes(129);
    await bridge.previewLink("https://example.com/a");
    expect(previewLink).toHaveBeenCalledTimes(130);
  });

  it("caches a redirected link under both the requested and the final address", async () => {
    const previewLink = vi.fn(async () => ({
      url: "https://example.com/final",
      title: "Final",
      description: "",
      siteName: "s",
    }));
    const bridge = createTauriProductivityBridge(
      { listSessions: async () => [], getTranscript: async () => [] },
      { previewLink },
    );
    await bridge.previewLink("https://short.example/x");
    await bridge.previewLink("https://short.example/x");
    await bridge.previewLink("https://example.com/final");
    expect(previewLink).toHaveBeenCalledTimes(1);
  });

  it("re-reads only the sessions that changed when the index is rebuilt", async () => {
    let stored = session("s2", "Stored chat", 1);
    const readSessionText = vi.fn(async () => ({
      title: "Stored chat",
      items: [{ itemId: "history-0", role: "user" as const, text: "deploy pipeline question" }],
    }));
    let loadedItems = [message("s1", "m1", "user", "fix the login bug")];
    const getTranscript = vi.fn(async (id: string) => (id === "s1" ? loadedItems : []));
    const bridge = createTauriProductivityBridge(
      {
        listSessions: async () => [session("s1", "Loaded chat", 2), stored],
        getTranscript,
        sessionSource: (id) =>
          id === "s1"
            ? { loaded: loadedItems }
            : { loaded: [], sessionFile: "/Users/test/.omp/agent/sessions/a.jsonl" },
      },
      { readSessionText, cacheMs: 0 },
    );
    expect(await bridge.searchTranscripts("pipeline")).toHaveLength(1);
    expect(await bridge.searchTranscripts("pipeline")).toHaveLength(1);
    expect(readSessionText).toHaveBeenCalledTimes(1);
    loadedItems = [...loadedItems, message("s1", "m2", "assistant", "the login bug is fixed")];
    expect(await bridge.searchTranscripts("fixed")).toHaveLength(1);
    expect(readSessionText).toHaveBeenCalledTimes(1);
    stored = session("s2", "Stored chat", 5);
    await bridge.searchTranscripts("pipeline");
    expect(readSessionText).toHaveBeenCalledTimes(2);
    await bridge.rebuildSearch();
    await bridge.searchTranscripts("pipeline");
    expect(readSessionText).toHaveBeenCalledTimes(3);
  });

  it("notices a streamed edit to the last message and drops deleted sessions", async () => {
    const items = [message("s1", "m1", "assistant", "partial")];
    let sessions = [session("s1", "Streaming chat", 1)];
    const bridge = createTauriProductivityBridge(
      {
        listSessions: async () => sessions,
        getTranscript: async () => items,
        sessionSource: () => ({ loaded: items }),
      },
      { cacheMs: 0 },
    );
    expect(await bridge.searchTranscripts("complete")).toHaveLength(0);
    items[0] = message("s1", "m1", "assistant", "partial then complete answer");
    expect(await bridge.searchTranscripts("complete")).toHaveLength(1);
    sessions = [];
    expect(await bridge.searchTranscripts("complete")).toHaveLength(0);
  });
});
