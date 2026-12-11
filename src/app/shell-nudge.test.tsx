/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession } from "../backend/types";
import { LONG_TASK_MS, STAR_ON_GITHUB } from "./nudge-rules";
import {
  forgetNudgeState,
  getNudgeSnapshot,
  noteNudgeActiveDay,
} from "./nudge-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  transcript: null as null | { sessionId: string },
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

const DAY = 86_400_000;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  window.localStorage.clear();
  forgetNudgeState();
  // Three days of use already: only the turn decides.
  for (let day = 1; day <= 3; day += 1) noteNudgeActiveDay(Date.now() - day * DAY);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.transcript = null;
  probe.sessions = [];
  probe.listeners = [];
  window.localStorage.clear();
  forgetNudgeState();
  vi.restoreAllMocks();
});

async function mountApp(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  await vi.waitFor(() => expect(probe.transcript).not.toBeNull());
}

async function emit(event: AgentEvent): Promise<void> {
  await act(async () => {
    for (const listener of probe.listeners) listener(event);
  });
}

describe("one-time nudge in the shell", () => {
  it("shows the star card above the composer after a long turn completes, and closing it answers it", async () => {
    const startedAt = Date.now() - LONG_TASK_MS - 5_000;
    probe.sessions = [
      session({ id: "only", title: "긴 작업", status: "running", liveStatus: { turnStartedAtMs: startedAt } }),
    ];
    await mountApp();
    expect(document.querySelector(".nudge-card")).toBeNull();

    await emit({ type: "session.updated", session: session({ id: "only", title: "긴 작업", status: "idle", unread: true }) });
    await emit({ type: "session.activity", sessionId: "only", title: "긴 작업", unread: true, category: "completed" });

    await vi.waitFor(() => expect(document.querySelector(".nudge-card")).not.toBeNull());
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);

    await act(async () => document.querySelector<HTMLButtonElement>(".nudge-card__close")!.click());
    expect(document.querySelector(".nudge-card")).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
  });

  it("stays away after a short turn", async () => {
    probe.sessions = [
      session({ id: "only", title: "짧은 작업", status: "running", liveStatus: { turnStartedAtMs: Date.now() - 20_000 } }),
    ];
    await mountApp();

    await emit({ type: "session.updated", session: session({ id: "only", title: "짧은 작업", status: "idle", unread: true }) });
    await emit({ type: "session.activity", sessionId: "only", title: "짧은 작업", unread: true, category: "completed" });

    expect(document.querySelector(".nudge-card")).toBeNull();
    expect(getNudgeSnapshot().armed).toBeNull();
  });
});
