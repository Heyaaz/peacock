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
});
