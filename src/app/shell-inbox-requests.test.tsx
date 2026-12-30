/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession, TranscriptItem } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  permission: undefined as undefined | "view" | "control",
  sidebarRenders: 0,
  items: [] as TranscriptItem[],
  reads: [] as string[],
  resolveToolCall: vi.fn(),
  answerQuestion: vi.fn(),
  listeners: new Set<(event: AgentEvent) => void>(),
}));

function session(id: string, status: AgentSession["status"], updatedAtMs: number): AgentSession {
  return {
    id,
    title: `세션 ${id}`,
    subtitle: "",
    workspace: "/work/alpha",
    runtime: "gjc",
    status,
    updatedAt: "now",
    updatedAtMs,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
  };
}

vi.mock("../backend/use-agent-backend", () => {
  const remote = {
    getStatus: async () => ({ state: "connected" as const, permission: probe.permission, deviceName: "iPhone" }),
    subscribe: () => () => undefined,
    pair: async () => undefined,
    forget: () => undefined,
    refresh: async () => undefined,
  };
  const backend = new Proxy(
    {
      get remoteAccess() {
        return probe.permission ? remote : undefined;
      },
      usage: undefined,
      unsupportedActions: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => [session("open", "idle", 2), session("ask", "waiting", 1)],
      getTranscript: async (sessionId: string) => {
        probe.reads.push(sessionId);
        return sessionId === "ask" ? probe.items.map((item) => ({ ...item })) : [];
      },
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) => selectTranscriptPage([], request),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      resolveToolCall: (...args: unknown[]) => probe.resolveToolCall(...args),
      answerQuestion: (...args: unknown[]) => probe.answerQuestion(...args),
      subscribe: (listener: (event: AgentEvent) => void) => {
        probe.listeners.add(listener);
        return () => probe.listeners.delete(listener);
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
vi.mock("./sidebar", () => ({
  Sidebar: (props: { onToggleInbox: () => void }) => {
    probe.sidebarRenders += 1;
    return createElement("button", { type: "button", className: "inbox-entry", onClick: props.onToggleInbox });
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
  Transcript: () => null,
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
  probe.permission = undefined;
  probe.items = [];
  probe.reads = [];
  probe.listeners.clear();
  probe.resolveToolCall.mockReset();
  probe.answerQuestion.mockReset();
  window.localStorage.clear();
});

const approval: TranscriptItem = {
  id: "call-1",
  kind: "tool",
  sessionId: "ask",
  name: "bash",
  description: "rm x",
  command: "rm x",
  status: "approval-required",
  permissionOptions: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
  createdAt: "now",
};

const asked: TranscriptItem = {
  id: "gate-1",
  kind: "question",
  sessionId: "ask",
  question: "어느 쪽?",
  options: [{ label: "왼쪽" }],
  multi: false,
  status: "pending",
  answerable: true,
  createdAt: "now",
  tag: "pending",
  expectedSessionId: "ask",
};

const askRow = () =>
  [...host!.querySelectorAll<HTMLButtonElement>(".inbox-row__button")].find(
    (button) => button.querySelector("strong")?.textContent === "세션 ask",
  )!;

const answerButton = (text: string) =>
  [...host!.querySelectorAll<HTMLButtonElement>(".inbox-request button")].find(
    (button) => button.textContent === text,
  )!;

async function openInbox(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  await vi.waitFor(() => expect(host!.querySelector(".inbox-entry")).not.toBeNull());
  await act(async () => host!.querySelector<HTMLButtonElement>(".inbox-entry")!.click());
  await vi.waitFor(() => expect(askRow()).toBeDefined());
}

describe("answering from the Inbox inside the shell", () => {
  it("sends the decision and the answer to that session while the selected one is another", async () => {
    probe.items = [approval];
    probe.resolveToolCall.mockImplementation(async () => {
      probe.items = [asked];
    });
    probe.answerQuestion.mockResolvedValue(undefined);
    await openInbox();

    await act(async () => askRow().click());
    await vi.waitFor(() => expect(answerButton("이번만 허용")).toBeDefined());
    await act(async () => answerButton("이번만 허용").click());
    expect(probe.resolveToolCall).toHaveBeenCalledExactlyOnceWith("call-1", { optionId: "allow_once" });
    expect(host!.querySelector(".inbox-request")).toBeNull();

    probe.answerQuestion.mockImplementation(async () => {
      probe.items = [];
    });
    await act(async () => askRow().click());
    await vi.waitFor(() => expect(answerButton("1왼쪽")).toBeDefined());
    await act(async () => answerButton("1왼쪽").click());
    expect(probe.answerQuestion).toHaveBeenCalledExactlyOnceWith(
      "ask",
      "gate-1",
      { selected: ["왼쪽"] },
      expect.any(String),
    );
    expect(host!.querySelector(".inbox-request")).toBeNull();
  });

  it("shows the usual error and keeps the row open when the decision is refused", async () => {
    probe.items = [approval];
    probe.resolveToolCall.mockRejectedValue(new Error("이미 처리된 요청입니다"));
    await openInbox();
    await act(async () => askRow().click());
    await vi.waitFor(() => expect(answerButton("이번만 허용")).toBeDefined());

    await act(async () => answerButton("이번만 허용").click());

    expect(host!.querySelector(".app-toast__message")?.textContent).toBe("이미 처리된 요청입니다");
    expect(host!.querySelector(".inbox-request .approval-dock")).not.toBeNull();
    expect(host!.querySelector<HTMLFieldSetElement>(".inbox-request fieldset")!.disabled).toBe(false);
  });

  it("does not draw the shell again while it keeps reading the unfolded request", async () => {
    probe.items = [approval];
    await openInbox();
    await act(async () => askRow().click());
    await vi.waitFor(() => expect(answerButton("이번만 허용")).toBeDefined());
    const renders = probe.sidebarRenders;
    const reads = probe.reads.filter((id) => id === "ask").length;

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_200));
    });

    expect(probe.reads.filter((id) => id === "ask").length).toBeGreaterThanOrEqual(reads + 2);
    expect(probe.sidebarRenders).toBe(renders);
  });

  it("opens the session without unfolding on a device that may only look", async () => {
    probe.permission = "view";
    probe.items = [approval];
    await openInbox();
    expect(askRow().hasAttribute("aria-expanded")).toBe(false);

    await act(async () => askRow().click());

    expect(host!.querySelector(".inbox-view")).toBeNull();
    expect(host!.querySelector(".inbox-request")).toBeNull();
  });

  it("unfolds on a paired device that may control", async () => {
    probe.permission = "control";
    probe.items = [approval];
    await openInbox();

    await act(async () => askRow().click());

    await vi.waitFor(() => expect(answerButton("이번만 허용")).toBeDefined());
  });
});
