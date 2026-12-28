/**
 * @vitest-environment happy-dom
 */
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import type { AgentEvent, AgentSession } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  session: null as AgentSession | null,
  workers: [] as string[],
  sessions: [] as AgentSession[],
  selectSession: null as null | ((sessionId: string) => void),
  refreshSessionContext: null as null | ((sessionId: string) => Promise<void>),
  transcript: null as null | { sessionId: string },
  terminalMounts: [] as string[],
  terminalUnmounts: [] as string[],
  agentTerminalMounts: [] as string[],
  agentTerminalUnmounts: [] as string[],
}));

vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      usage: undefined,
      unsupportedActions: undefined,
      terminalSessions: true,
      delegations: {
        list: () => probe.workers.map((sessionId) => ({ id: sessionId, sessionId, conductorSessionId: "conductor" })),
        onChanged: () => () => undefined,
        autoWake: () => true,
        setAutoWake: async () => undefined,
      },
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
      refreshSessionContext: async (sessionId: string) => {
        await probe.refreshSessionContext?.(sessionId);
      },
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
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
  Transcript: (props: { sessionId: string }) => {
    probe.transcript = props;
    return null;
  },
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
  const { createElement, useEffect } = await import("react");
  return {
    TerminalView: ({ session, active }: { session?: string; active?: boolean }) => {
      useEffect(() => {
        if (!session) return;
        probe.agentTerminalMounts.push(session);
        return () => {
          probe.agentTerminalUnmounts.push(session);
        };
      }, [session]);
      return createElement("div", {
        "data-agent-terminal": session,
        "data-agent-terminal-active": String(active),
      });
    },
  };
});
vi.mock("./terminal-session-pane", async () => {
  const { createElement, useEffect } = await import("react");
  return {
    TerminalSessionPane: ({ session, visible }: { session: AgentSession; visible?: boolean }) => {
      useEffect(() => {
        probe.terminalMounts.push(session.id);
        return () => {
          probe.terminalUnmounts.push(session.id);
        };
      }, [session.id]);
      return createElement("div", {
        "data-terminal-session": session.id,
        "data-terminal-visible": String(visible),
      });
    },
  };
});

import App from "./shell";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  window.localStorage.clear();
  probe.session = {
    id: "agy-cc7e1fee-cb9b-4007-a949-fe6cd1fa4bec",
    title: "peacock",
    subtitle: "Antigravity · peacock",
    workspace: "/Users/byeonheejae/pro/peacock",
    runtime: "antigravity-acp",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#3186FF",
    ownership: "gajae",
    attachment: "attached",
    agentKind: "antigravity",
    surfaces: ["chat"],
  };
  probe.transcript = null;
  probe.selectSession = null;
  probe.sessions = [];
  probe.terminalMounts = [];
  probe.terminalUnmounts = [];
  probe.agentTerminalMounts = [];
  probe.agentTerminalUnmounts = [];
  probe.workers = [];
});

afterEach(() => {
  probe.selectSession = null;
  probe.sessions = [];
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.refreshSessionContext = null;
  probe.session = null;
  probe.transcript = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("selecting an empty Antigravity session", () => {
  it("asks the backend to open the session context even when the transcript page is empty", async () => {
    const refresh = vi.fn(async () => undefined);
    probe.refreshSessionContext = refresh;
    probe.sessions = [probe.session!];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(StrictMode, null, createElement(App)));
    });
    await vi.waitFor(() => expect(probe.transcript).not.toBeNull());
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith(probe.session!.id));
  });

  it("leaves an OMP chat stopped when it is selected without sending anything", async () => {
    const refresh = vi.fn(async (_sessionId: string): Promise<void> => undefined);
    probe.refreshSessionContext = refresh;
    probe.session = {
      ...probe.session!,
      id: "omp-chat",
      title: "OMP",
      runtime: "omp-rpc",
      agentKind: "omp",
    };
    probe.sessions = [probe.session];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(StrictMode, null, createElement(App)));
    });
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe("omp-chat"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks again after switching away and back to a session whose empty transcript is cached", async () => {
    const refresh = vi.fn(async (_sessionId: string): Promise<void> => undefined);
    probe.refreshSessionContext = refresh;
    const other: AgentSession = {
      ...probe.session!,
      id: "other",
      title: "other",
      runtime: "gjc",
      agentKind: "gjc",
      surfaces: ["chat"],
    };
    probe.sessions = [probe.session!, other];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(StrictMode, null, createElement(App)));
    });
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe(probe.session!.id));
    const agyCalls = () => refresh.mock.calls.filter(([sessionId]) => sessionId === probe.session!.id).length;
    await vi.waitFor(() => expect(agyCalls()).toBeGreaterThan(0));
    const callsBeforeRevisit = agyCalls();
    await act(async () => probe.selectSession!("other"));
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe("other"));
    await act(async () => probe.selectSession!(probe.session!.id));
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe(probe.session!.id));
    await vi.waitFor(() => expect(agyCalls()).toBeGreaterThan(callsBeforeRevisit));
  });

  it("keeps a terminal mounted when another session is selected and restores it on return", async () => {
    const terminal: AgentSession = {
      ...probe.session!,
      id: "claude-terminal",
      title: "Claude Code",
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal"],
    };
    const chat: AgentSession = {
      ...probe.session!,
      id: "other-chat",
      title: "Other chat",
      runtime: "gjc",
      agentKind: "gjc",
      surfaces: ["chat"],
    };
    probe.sessions = [terminal, chat];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    await vi.waitFor(() => expect(probe.selectSession).not.toBeNull());
    await act(async () => probe.selectSession!(terminal.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-terminal-session="claude-terminal"]')
          ?.getAttribute("data-terminal-visible"),
      ).toBe("true"),
    );
    await act(async () => probe.selectSession!(chat.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-terminal-session="claude-terminal"]')
          ?.getAttribute("data-terminal-visible"),
      ).toBe("false"),
    );
    expect(probe.terminalUnmounts).not.toContain(terminal.id);
    await act(async () => probe.selectSession!(terminal.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-terminal-session="claude-terminal"]')
          ?.getAttribute("data-terminal-visible"),
      ).toBe("true"),
    );
    expect(probe.terminalMounts.filter((id) => id === terminal.id)).toHaveLength(1);
    expect(probe.terminalUnmounts).not.toContain(terminal.id);
  });

  it("prewarms local terminal sessions before they are selected", async () => {
    const agent: AgentSession = {
      ...probe.session!,
      id: "prewarmed-agent",
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal", "chat"],
      machineId: undefined,
    };
    const shell: AgentSession = {
      ...probe.session!,
      id: "prewarmed-shell",
      runtime: "herdr",
      agentKind: "shell",
      surfaces: ["terminal"],
      machineId: undefined,
    };
    probe.sessions = [probe.session!, agent, shell];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    await vi.waitFor(() => {
      expect(probe.agentTerminalMounts).toContain(agent.id);
    });
    expect(probe.terminalMounts).not.toContain(shell.id);
    expect(probe.agentTerminalUnmounts).not.toContain(agent.id);
    expect(probe.terminalUnmounts).not.toContain(shell.id);
  });

  it("does not bring the terminals of delegated workers back before they are selected", async () => {
    const terminal = (id: string): AgentSession => ({
      ...probe.session!,
      id,
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal", "chat"],
      machineId: undefined,
    });
    probe.workers = ["finished-worker"];
    probe.sessions = [probe.session!, terminal("finished-worker"), terminal("own-agent")];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    await vi.waitFor(() => expect(probe.agentTerminalMounts).toContain("own-agent"));
    expect(probe.agentTerminalMounts).not.toContain("finished-worker");
    await act(async () => probe.selectSession!("finished-worker"));
    await vi.waitFor(() => expect(probe.agentTerminalMounts).toContain("finished-worker"));
  });

  it("keeps a Claude Code agent terminal mounted while another session is selected", async () => {
    const terminal: AgentSession = {
      ...probe.session!,
      id: "claude-agent-terminal",
      title: "Claude Code",
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal", "chat"],
    };
    const chat: AgentSession = {
      ...probe.session!,
      id: "other-chat",
      title: "Other chat",
      runtime: "gjc",
      agentKind: "gjc",
      surfaces: ["chat"],
    };
    probe.sessions = [terminal, chat];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    await vi.waitFor(() => expect(probe.selectSession).not.toBeNull());
    await act(async () => probe.selectSession!(terminal.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-agent-terminal="claude-agent-terminal"]')
          ?.getAttribute("data-agent-terminal-active"),
      ).toBe("true"),
    );
    await act(async () => probe.selectSession!(chat.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-agent-terminal="claude-agent-terminal"]')
          ?.getAttribute("data-agent-terminal-active"),
      ).toBe("false"),
    );
    expect(probe.agentTerminalUnmounts).not.toContain(terminal.id);
    await act(async () => probe.selectSession!(terminal.id));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector('[data-agent-terminal="claude-agent-terminal"]')
          ?.getAttribute("data-agent-terminal-active"),
      ).toBe("true"),
    );
    expect(probe.agentTerminalMounts.filter((id) => id === terminal.id)).toHaveLength(1);
    expect(probe.agentTerminalUnmounts).not.toContain(terminal.id);
  });
});
