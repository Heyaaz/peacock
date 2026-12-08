import { describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  CreateSessionInput,
  MessageDelivery,
} from "../shared/agent-contract.js";
import type { ChatMessage } from "../shared/agent-contract.js";
import type { ResolvedMessageInput } from "./gjc-sdk-model.js";
import {
  handoffRequest,
  handoffSession,
  type ProviderHandoffHost,
} from "./provider-handoff.js";

function session(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "source-1",
    title: "정리 작업",
    subtitle: "project",
    workspace: "/work/project",
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

function message(content: string): ChatMessage {
  return {
    id: "m1",
    kind: "message",
    sessionId: "source-1",
    role: "user",
    content,
    createdAt: "2026-12-05T00:00:00.000Z",
  };
}

function host(
  options: {
    source?: AgentSession;
    transcript?: ChatMessage[];
    send?: (input: ResolvedMessageInput) => Promise<MessageDelivery>;
  } = {},
): ProviderHandoffHost & {
  created: CreateSessionInput[];
  sent: ResolvedMessageInput[];
  deleted: string[];
} {
  const source = options.source ?? session();
  const created: CreateSessionInput[] = [];
  const sent: ResolvedMessageInput[] = [];
  const deleted: string[] = [];
  return {
    created,
    sent,
    deleted,
    listSessions: async () => [source],
    getTranscript: async () => options.transcript ?? [message("재시도를 고쳐 주세요.")],
    createSession: async (input) => {
      created.push(input);
      return session({
        id: "target-1",
        title: input.title ?? "target",
        workspace: input.workspace,
        runtime: input.runtime,
        agentKind: input.agentKind,
      });
    },
    deleteSession: async (sessionId) => {
      deleted.push(sessionId);
    },
    sendMessage: async (_sessionId, input) => {
      sent.push(input);
      return options.send ? options.send(input) : "prompt";
    },
    sendFirstMessage: async (_sessionId, input) => {
      sent.push(input);
      return options.send ? options.send(input) : "prompt";
    },
  };
}

describe("handoffSession", () => {
  it("opens the target's chat in the same folder and sends the carried conversation", async () => {
    const fake = host();
    const result = await handoffSession(fake, {
      sourceSessionId: "source-1",
      targetAgentKind: "omp",
    });
    expect(result.session.id).toBe("target-1");
    expect(result.delivery).toEqual({ kind: "sent" });
    expect(fake.created[0]).toMatchObject({
      runtime: "omp-rpc",
      agentKind: "omp",
      surface: "chat",
      workspace: "/work/project",
      isolation: "workspace",
    });
    expect(fake.created[0]?.title).toContain("Oh My Pi");
    expect(fake.sent[0]?.text).toContain("재시도를 고쳐 주세요.");
    expect(fake.sent[0]?.text).toContain("이전 세션: 정리 작업 (source-1)");
    expect(fake.deleted).toEqual([]);
  });

  it("refuses a target that cannot receive, and the source's own agent", async () => {
    await expect(
      handoffSession(host(), {
        sourceSessionId: "source-1",
        targetAgentKind: "codex",
      }),
    ).rejects.toThrow("Codex");
    await expect(
      handoffSession(host(), {
        sourceSessionId: "source-1",
        targetAgentKind: "gjc",
      }),
    ).rejects.toThrow("이어갈 수 없습니다");
  });

  it("opens Claude Code's terminal and sends once it is ready", async () => {
    const fake = host();
    const result = await handoffSession(fake, {
      sourceSessionId: "source-1",
      targetAgentKind: "claude",
    });
    expect(result.delivery).toMatchObject({ kind: "pending" });
    expect(fake.created[0]).toMatchObject({
      runtime: "herdr",
      agentKind: "claude",
      surface: "terminal",
      workspace: "/work/project",
      isolation: "workspace",
    });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    expect(fake.sent[0]?.text).toContain("재시도를 고쳐 주세요.");
    expect(fake.deleted).toEqual([]);
  });

  it("removes the new session when the target refuses the message", async () => {
    const fake = host({
      send: async () => ({ kind: "not_executed", detail: "busy" }),
    });
    await expect(
      handoffSession(fake, {
        sourceSessionId: "source-1",
        targetAgentKind: "antigravity",
      }),
    ).rejects.toThrow("busy");
    expect(fake.deleted).toEqual(["target-1"]);
  });

  it("removes the new session when sending throws", async () => {
    const fake = host({
      send: async () => {
        throw new Error("transport down");
      },
    });
    await expect(
      handoffSession(fake, {
        sourceSessionId: "source-1",
        targetAgentKind: "antigravity",
      }),
    ).rejects.toThrow("transport down");
    expect(fake.deleted).toEqual(["target-1"]);
  });

  it("refuses a session with no conversation and an unknown source", async () => {
    await expect(
      handoffSession(host({ transcript: [] }), {
        sourceSessionId: "source-1",
        targetAgentKind: "omp",
      }),
    ).rejects.toThrow("이어갈 대화가 없습니다");
    const fake = host();
    fake.listSessions = async () => [];
    await expect(
      handoffSession(fake, {
        sourceSessionId: "missing",
        targetAgentKind: "omp",
      }),
    ).rejects.toThrow("찾지 못했습니다");
  });
});

describe("handoffRequest", () => {
  it("accepts exactly a source id and a known agent kind", () => {
    expect(
      handoffRequest({ sourceSessionId: "s1", targetAgentKind: "omp" }),
    ).toEqual({ sourceSessionId: "s1", targetAgentKind: "omp" });
    expect(() =>
      handoffRequest({ sourceSessionId: "s1", targetAgentKind: "omp", extra: 1 }),
    ).toThrow("unknown field");
    expect(() =>
      handoffRequest({ sourceSessionId: "", targetAgentKind: "omp" }),
    ).toThrow("source session");
    expect(() =>
      handoffRequest({ sourceSessionId: "s1", targetAgentKind: "nope" }),
    ).toThrow("target agent");
  });
});
