/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteClientStatus } from "../../shared/remote-protocol";
import type { AgentEvent, AgentSession, CreateSessionInput } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  status: { state: "connected", permission: "control" } as RemoteClientStatus,
  statusListeners: new Set<(status: RemoteClientStatus) => void>(),
  sessions: [] as AgentSession[],
  listeners: new Set<(event: AgentEvent) => void>(),
  created: [] as CreateSessionInput[],
  sent: [] as Array<[string, string]>,
  trust: [] as Array<[string, string, string]>,
}));

vi.mock("../backend/use-agent-backend", async () => {
  const backend = new Proxy(
    {
      remoteAccess: {
        getStatus: async () => probe.status,
        subscribe: (listener: (status: RemoteClientStatus) => void) => {
          probe.statusListeners.add(listener);
          return () => probe.statusListeners.delete(listener);
        },
        pair: async () => undefined,
        forget: () => undefined,
        refresh: async () => undefined,
      },
      unsupportedActions: new Set(["removeSession", "forkSession", "resumeSession", "compactSession", "cycleThinking", "goalControl", "gitWrite"]),
      usage: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => {
        if (probe.status.state !== "connected") throw new Error("not paired");
        return probe.sessions.map((session) => ({ ...session }));
      },
      listSessionRoots: async () => [{ root: "/work/alpha", name: "alpha" }],
      listStartableAgents: async () => [
        { id: "claude", name: "Claude Code", installed: true, runtime: "herdr", surface: "terminal" },
        { id: "antigravity", name: "Antigravity", installed: true, runtime: "antigravity-acp", surface: "chat" },
      ],
      getTranscript: async () => [],
      getTranscriptPage: async () => ({ items: [], hasMore: false }),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      createSession: async (input: CreateSessionInput) => {
        probe.created.push(input);
        const made = {
          id: "terminal-new",
          title: "alpha",
          subtitle: "alpha",
          workspace: input.workspace,
          runtime: input.runtime === "herdr" ? "terminal" : input.runtime,
          agentKind: input.agentKind,
          status: "idle",
          updatedAt: "now",
          updatedAtMs: 500,
          pinned: false,
          unread: false,
          accent: "#56d4dd",
          ownership: "gajae",
          attachment: "attached",
          surfaces: input.runtime === "herdr" ? ["terminal"] : ["chat"],
          capabilities: { send: false, cancel: true, approvals: false, git: true },
        } as unknown as AgentSession;
        probe.sessions = [made, ...probe.sessions];
        return made;
      },
      sendMessage: async (sessionId: string, input: { text: string }) => {
        probe.sent.push([sessionId, input.text]);
        return "prompt" as const;
      },
      subscribe: (listener: (event: AgentEvent) => void) => {
        probe.listeners.add(listener);
        return () => probe.listeners.delete(listener);
      },
      answerTrust: async (sessionId: string, promptId: string, decision: string) => {
        probe.trust.push([sessionId, promptId, decision]);
        return "trusted" as const;
      },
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
vi.mock("./settings", () => ({ SettingsDialog: () => null }));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));

import App from "./shell";

const existing = {
  id: "existing",
  title: "existing",
  subtitle: "alpha",
  workspace: "/work/alpha",
  runtime: "gjc",
  agentKind: "gjc",
  status: "idle",
  updatedAt: "now",
  updatedAtMs: 100,
  pinned: false,
  unread: false,
  accent: "#ff8a34",
  ownership: "gajae",
  attachment: "attached",
} as AgentSession;

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  probe.status = { state: "connected", permission: "control" };
  probe.sessions = [existing];
  probe.created = [];
  probe.sent = [];
  probe.trust = [];
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.listeners.clear();
  probe.statusListeners.clear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

async function mount(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  return host;
}

const titles = (node: HTMLElement) =>
  [...node.querySelectorAll(".session-row strong")].map((title) => title.textContent);

const click = async (element: Element) => act(async () => (element as HTMLElement).click());

async function createFromPhone(node: HTMLElement, agent: string) {
  await vi.waitFor(() => expect(titles(node)).toEqual(["existing"]));
  await click(node.querySelector('.sidebar-actions button[title="새 세션"]')!);
  const radio = await vi.waitFor(() => {
    const found = document.querySelector<HTMLInputElement>(`input[name="session-agent"][value="${agent}"]`);
    expect(found).not.toBeNull();
    return found!;
  });
  await click(radio);
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLButtonElement>('.new-session-dialog button[type="submit"]')!.disabled).toBe(false),
  );
  await act(async () => {
    document.querySelector(".new-session-dialog")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const chatInput = (node: HTMLElement) =>
  node.querySelector<HTMLTextAreaElement>('.composer--terminal-agent textarea');

describe("starting an agent from a phone", () => {
  it("opens a new Claude session as a chat and sends the first message once Claude is ready", async () => {
    const node = await mount();
    await createFromPhone(node, "claude");
    expect(probe.created).toEqual([
      expect.objectContaining({ runtime: "herdr", agentKind: "claude", workspace: "/work/alpha" }),
    ]);
    const input = await vi.waitFor(() => {
      expect(chatInput(node)).not.toBeNull();
      return chatInput(node)!;
    });
    expect(input.disabled).toBe(true);
    await act(async () => {
      for (const listener of probe.listeners)
        listener({
          type: "session.updated",
          session: { ...probe.sessions[0]!, capabilities: { ...probe.sessions[0]!.capabilities!, send: true } },
        });
    });
    expect(chatInput(node)!.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(chatInput(node), "안녕");
      chatInput(node)!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      chatInput(node)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(probe.sent).toEqual([["terminal-new", "안녕"]]);
  });

  it("shows a phone that the agent is getting ready, then why it did not start", async () => {
    const node = await mount();
    await createFromPhone(node, "claude");
    const update = async (terminalStartup: "starting" | "failed") =>
      act(async () => {
        for (const listener of probe.listeners)
          listener({ type: "session.updated", session: { ...probe.sessions[0]!, terminalStartup } });
      });
    await vi.waitFor(() => expect(chatInput(node)).not.toBeNull());
    await update("starting");
    expect(node.querySelector(".composer--terminal-agent .composer-hint")!.textContent).toBe("Claude Code 준비 중입니다.");
    await update("failed");
    expect(node.querySelector(".composer--terminal-agent .composer-error")!.textContent).toContain("시작하지 못했습니다");
    expect(chatInput(node)!.disabled).toBe(true);
  });

  const show = async (patch: Partial<AgentSession>) =>
    act(async () => {
      for (const listener of probe.listeners)
        listener({ type: "session.updated", session: { ...probe.sessions[0]!, ...patch } });
    });
  const asked: Partial<AgentSession> = {
    status: "waiting",
    terminalStartup: "needs-answer",
    trustPrompt: { id: "card-1", path: "/work/alpha" },
  };

  it("asks the phone to trust the folder and sends back only the decision", async () => {
    const node = await mount();
    await createFromPhone(node, "claude");
    await vi.waitFor(() => expect(chatInput(node)).not.toBeNull());
    await show(asked);
    const card = node.querySelector(".approval-dock--trust")!;
    expect(card.querySelector(".approval-dock-path")!.textContent).toBe("/work/alpha");
    expect(node.querySelector(".composer--terminal-agent .composer-hint")).toBeNull();
    expect(chatInput(node)!.disabled).toBe(true);
    await click([...card.querySelectorAll("button")].find((entry) => entry.textContent === "신뢰하고 시작")!);
    expect(probe.trust).toEqual([["terminal-new", "card-1", "trust"]]);
    expect(probe.sent).toEqual([]);
    await show({ status: "idle", terminalStartup: "starting" });
    expect(node.querySelector(".approval-dock--trust")).toBeNull();
  });

  it("gives a view-only phone no card and sends it to the Mac", async () => {
    const node = await mount();
    await createFromPhone(node, "claude");
    await vi.waitFor(() => expect(chatInput(node)).not.toBeNull());
    await act(async () => {
      probe.status = { state: "connected", permission: "view" };
      for (const listener of probe.statusListeners) listener(probe.status);
    });
    await show(asked);
    expect(node.querySelector(".approval-dock--trust")).toBeNull();
    expect(node.querySelector(".composer--terminal-agent .composer-hint")!.textContent).toContain("Mac의 터미널에서");
  });

  it("says a session whose folder was not trusted did not start", async () => {
    const node = await mount();
    await createFromPhone(node, "claude");
    await vi.waitFor(() => expect(chatInput(node)).not.toBeNull());
    await show({ terminalStartup: "cancelled" });
    expect(node.querySelector(".composer--terminal-agent .composer-hint")!.textContent).toBe(
      "폴더를 신뢰하지 않아 세션을 시작하지 않았습니다.",
    );
    expect(node.querySelector(".approval-dock--trust")).toBeNull();
    expect(chatInput(node)!.disabled).toBe(true);
  });

  it("starts agy as a chat session", async () => {
    const node = await mount();
    await createFromPhone(node, "antigravity");
    expect(probe.created).toEqual([
      expect.objectContaining({ runtime: "antigravity-acp", agentKind: "antigravity" }),
    ]);
    await vi.waitFor(() => expect(node.querySelector(".composer textarea")).not.toBeNull());
    expect(node.querySelector(".composer--terminal-agent")).toBeNull();
  });

  it("reads the sessions as soon as the phone is paired", async () => {
    probe.status = { state: "pairing" };
    const node = await mount();
    expect(titles(node)).toEqual([]);
    await act(async () => {
      probe.status = { state: "connected", permission: "control" };
      for (const listener of probe.statusListeners) listener(probe.status);
    });
    await vi.waitFor(() => expect(titles(node)).toEqual(["existing"]));
  });
});
