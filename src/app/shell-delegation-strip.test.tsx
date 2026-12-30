/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import type { AgentEvent, AgentSession } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  sessions: [] as AgentSession[],
  records: [] as DelegationRecord[],
  terminalSessions: true,
  selectSession: null as null | ((sessionId: string) => void),
}));

vi.mock("../backend/use-agent-backend", () => {
  const board = {
    list: () => probe.records,
    onChanged: () => () => undefined,
    autoWake: () => true,
    setAutoWake: async () => undefined,
    cancelWorker: async () => undefined,
  };
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      usage: undefined,
      unsupportedActions: undefined,
      get terminalSessions() {
        return probe.terminalSessions;
      },
      delegations: board,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => probe.sessions.map((session) => ({ ...session })),
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, _request?: TranscriptPageRequest) => ({
        items: [],
        requests: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      }),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      subscribe: (_listener: (event: AgentEvent) => void) => () => undefined,
      markSessionRead: async () => undefined,
      getGoal: async () => ({ enabled: false, completed: 0, total: 0 }),
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        return () => Promise.resolve(undefined);
      },
    },
  );
  return { useAgentBackend: () => backend };
});

vi.mock("./sidebar", () => ({
  Sidebar: (props: { onSelect: (sessionId: string) => void }) => {
    probe.selectSession = props.onSelect;
    return null;
  },
}));
vi.mock("./composer", () => ({
  Composer: () => null,
  subscribeComposerReleaseRetry: () => () => undefined,
  releaseQueuedSession: async () => undefined,
}));
vi.mock("./terminal-chat-composer", () => ({ TerminalChatComposer: () => null }));
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
  Transcript: () => null,
}));
vi.mock("./dialogs", () => ({
  GlobalSearchDialog: () => null,
  NewSessionDialog: () => null,
  ResumeSessionDialog: () => null,
}));
vi.mock("./inspector", () => ({
  DiffPanel: () => null,
  GoalProgressRow: () => null,
  Inspector: () => null,
}));
vi.mock("./settings", () => ({ SettingsDialog: () => null }));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));
vi.mock("./terminal-view", async () => {
  const { createElement } = await import("react");
  return {
    TerminalView: ({ session }: { session?: string }) => createElement("div", { "data-agent-terminal": session }),
  };
});
vi.mock("./terminal-session-pane", async () => {
  const { createElement } = await import("react");
  return {
    TerminalSessionPane: ({ session, footer }: { session: AgentSession; footer?: import("react").ReactNode }) =>
      createElement("div", { "data-terminal-session": session.id }, footer),
  };
});

import App from "./shell";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const session = (overrides: Partial<AgentSession> & { id: string }): AgentSession => ({
  title: overrides.id,
  subtitle: "alpha",
  workspace: "/work/alpha",
  runtime: "herdr",
  agentKind: "claude",
  surfaces: ["terminal"],
  status: "idle",
  updatedAt: "now",
  updatedAtMs: 1,
  pinned: false,
  unread: false,
  accent: "#ff8a34",
  ownership: "gajae",
  attachment: "attached",
  ...overrides,
});

const worker = session({ id: "worker", agentKind: "codex" });

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  window.localStorage.clear();
  errors = vi.spyOn(console, "error");
  probe.terminalSessions = true;
  probe.selectSession = null;
  probe.records = [
    {
      id: "dlg-1",
      requestId: "dlg-1",
      conductorSessionId: "conductor",
      agent: "codex",
      access: "read",
      title: "조사",
      state: "running",
      sessionId: "worker",
      createdAt: 1,
      updatedAt: 1,
      activityAt: 1,
      seq: 1,
      reportedSeq: 0,
    },
  ];
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.clear();
  const reported = errors.mock.calls.map((call) => String(call[0]));
  errors.mockRestore();
  expect(reported.filter((message) => message.includes("same key"))).toEqual([]);
});

async function open(conductor: AgentSession) {
  probe.sessions = [conductor, worker];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  await vi.waitFor(() => expect(probe.selectSession).not.toBeNull());
  await act(async () => probe.selectSession!(conductor.id));
  return host;
}

const strips = (node: HTMLElement) => node.querySelectorAll(".delegation-strip");

describe("delegation strip placement", () => {
  it.each<[string, Partial<AgentSession>]>([
    ["an Antigravity chat", { runtime: "antigravity-acp", agentKind: "antigravity", surfaces: ["chat"] }],
    ["an OMP chat", { runtime: "omp-rpc", agentKind: "omp", surfaces: ["chat"] }],
    ["a GJC chat", { runtime: "gjc", agentKind: "gjc", surfaces: ["chat"] }],
  ])("sits above the composer of %s conductor", async (_name, shape) => {
    const node = await open(session({ id: "conductor", ...shape }));
    await vi.waitFor(() => expect(node.querySelector(".composer-wrap .delegation-strip")).not.toBeNull());
    expect(strips(node)).toHaveLength(1);
  });

  it.each(["claude", "codex"] as const)("sits under the terminal of a %s conductor", async (agentKind) => {
    const node = await open(session({ id: "conductor", agentKind }));
    await vi.waitFor(() =>
      expect(node.querySelector('[data-terminal-session="conductor"] .delegation-strip')).not.toBeNull(),
    );
    expect(strips(node)).toHaveLength(1);
  });

  it("sits above the chat input of a terminal conductor seen without a terminal, as on a phone", async () => {
    probe.terminalSessions = false;
    const node = await open(session({ id: "conductor" }));
    await vi.waitFor(() => expect(node.querySelector(".composer-wrap .delegation-strip")).not.toBeNull());
    expect(strips(node)).toHaveLength(1);
  });

  it("sits under a terminal that also has a chat view", async () => {
    const node = await open(session({ id: "conductor", surfaces: ["terminal", "chat"] }));
    await vi.waitFor(() =>
      expect(node.querySelector('.terminal-session-slot[data-active="true"] .delegation-strip')).not.toBeNull(),
    );
    expect(strips(node)).toHaveLength(1);
    expect(node.querySelector('.terminal-session-slot[data-agent-terminal-slot="true"] > [data-agent-terminal]')).not.toBeNull();
  });

  it("opens the worker and leaves no line on a session that conducts nothing", async () => {
    const node = await open(session({ id: "conductor" }));
    await vi.waitFor(() => expect(node.querySelector(".delegation-strip-head")).not.toBeNull());
    await act(async () => node.querySelector<HTMLButtonElement>(".delegation-strip-head")!.click());
    await act(async () => node.querySelector<HTMLButtonElement>("button.delegation-strip-open")!.click());
    await vi.waitFor(() =>
      expect(node.querySelector('[data-terminal-session="worker"]')?.parentElement?.getAttribute("data-active")).toBe("true"),
    );
    expect(strips(node)).toHaveLength(0);
  });
});
