/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import type { AgentEvent, AgentSession } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  transcript: null as null | { sessionId: string },
  markRead: [] as string[],
  cancelled: [] as string[],
  sessions: [] as AgentSession[],
  listeners: [] as ((event: AgentEvent) => void)[],
}));

function session(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: "session",
    title: "Session",
    subtitle: "",
    workspace: "/work/alpha",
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

vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      usage: undefined,
      unsupportedActions: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => probe.sessions.map((row) => ({ ...row })),
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) =>
        selectTranscriptPage([], request),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      subscribe: (listener: (event: AgentEvent) => void) => {
        probe.listeners.push(listener);
        return () => {
          probe.listeners = probe.listeners.filter((entry) => entry !== listener);
        };
      },
      markSessionRead: async (sessionId: string) => {
        probe.markRead.push(sessionId);
      },
      cancelRun: async (sessionId: string) => {
        probe.cancelled.push(sessionId);
      },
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
  DeleteSessionDialog: () => null,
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

import App from "./shell";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.transcript = null;
  probe.markRead = [];
  probe.cancelled = [];
  probe.sessions = [];
  probe.listeners = [];
  vi.restoreAllMocks();
});

async function mount(node: ReturnType<typeof createElement>): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

function shortcutsDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="키보드 단축키"]');
}

const press = (init: KeyboardEventInit) =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

describe("⌘/ inside the shell", () => {
  it("opens the shortcut list, toggles it, and leaves the run behind it alone on Escape", async () => {
    probe.sessions = [session({ id: "s", status: "running" })];
    await mount(createElement(App));
    await vi.waitFor(() => expect(probe.transcript).not.toBeNull());

    // the chord needs ⌘: a bare slash is just a character
    await press({ key: "/" });
    expect(shortcutsDialog()).toBeNull();

    await press({ key: "/", code: "Slash", metaKey: true });
    expect(shortcutsDialog()).not.toBeNull();
    expect(shortcutsDialog()!.textContent).toContain("⌘K");

    // ⌘/ again closes it
    await press({ key: "/", code: "Slash", metaKey: true });
    expect(shortcutsDialog()).toBeNull();

    await press({ key: "/", code: "Slash", metaKey: true });
    expect(shortcutsDialog()).not.toBeNull();
    await press({ key: "Escape", code: "Escape" });
    expect(shortcutsDialog()).toBeNull();
    expect(probe.cancelled).toEqual([]);

    // with the list gone, Escape is the abort gesture again
    await press({ key: "Escape", code: "Escape" });
    expect(probe.cancelled).toEqual(["s"]);
  });
});
