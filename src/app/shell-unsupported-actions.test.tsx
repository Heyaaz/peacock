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
  unsupported: undefined as ReadonlySet<string> | undefined,
  sessions: [] as AgentSession[],
}));

function session(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "s-1",
    title: "대화",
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

// The real rail, composer and conversation, on a backend that names what it cannot do (a phone's).
vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      usage: undefined,
      get unsupportedActions() {
        return probe.unsupported;
      },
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
  probe.unsupported = undefined;
  probe.sessions = [];
  vi.restoreAllMocks();
});

async function mount(options: { waitForSession?: boolean } = {}): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  if (options.waitForSession ?? true)
    await vi.waitFor(() => expect(host!.querySelector(".session-row")).not.toBeNull());
  return host;
}

const REMOTE_LIKE = new Set([
  "createSession",
  "renameSession",
  "removeSession",
  "forkSession",
  "resumeSession",
  "compactSession",
  "sessionConfig",
  "cycleThinking",
  "goalControl",
  "gitWrite",
  "settings",
]);

describe("the shell on a backend that names what it cannot do", () => {
  it("draws the desktop's controls when it names nothing", async () => {
    probe.sessions = [session()];
    const node = await mount();
    expect(node.querySelector('.sidebar-actions button[title="새 세션"]')).not.toBeNull();
    expect(node.querySelector('.sidebar-footer button[title="설정"]')).not.toBeNull();
    await vi.waitFor(() => expect(node.querySelector(".composer-model > button")).not.toBeNull());
    expect(node.querySelector(".workspace-switcher")).not.toBeNull();
  });

  it("leaves out the new-session, settings, folder and model controls, and keeps the conversation", async () => {
    probe.unsupported = REMOTE_LIKE;
    probe.sessions = [session()];
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector(".composer")).not.toBeNull());
    expect(node.querySelector('button[title="새 세션"]')).toBeNull();
    expect(node.querySelector('.sidebar-footer button[title="설정"]')).toBeNull();
    expect(node.querySelector(".workspace-switcher")).toBeNull();
    expect(node.querySelector(".composer-model > button")).toBeNull();
    expect(node.querySelector(".composer-model__label")).not.toBeNull();
    // what it does offer is still there
    expect(node.querySelector(".session-row")).not.toBeNull();
    expect(node.querySelector("textarea")).not.toBeNull();
  });

  it("does not point at commands it cannot run in the empty conversation", async () => {
    probe.unsupported = REMOTE_LIKE;
    probe.sessions = [session()];
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector(".empty-conversation")).not.toBeNull());
    expect(node.querySelector(".empty-conversation__hints")?.textContent).not.toContain("/compact");
    expect(node.querySelector(".empty-conversation__hints")?.textContent).not.toContain("/resume");
    // with the other folders it could start a session in, there is no button for them either
    expect(node.querySelector(".empty-conversation__workspaces")).toBeNull();
  });

  it("names the commands it can run, as before, when it names nothing", async () => {
    probe.sessions = [session()];
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector(".empty-conversation")).not.toBeNull());
    expect(node.querySelector(".empty-conversation__hints")?.textContent).toContain("/compact, /resume");
  });

  it("shows no new-session button on the screen with no session", async () => {
    probe.unsupported = REMOTE_LIKE;
    const node = await mount({ waitForSession: false });
    await vi.waitFor(() => expect(node.querySelector(".workspace--empty")).not.toBeNull());
    expect(node.querySelector(".workspace-empty__room .button-primary")).toBeNull();
    expect(node.querySelector(".workspace-empty__lede")?.textContent).toContain("목록에서 세션을 골라");
  });
});
