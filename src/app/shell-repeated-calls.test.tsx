/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession, TranscriptItem } from "../backend/types";

const server = vi.hoisted(() => ({
  items: [] as TranscriptItem[],
  status: "running" as "running" | "idle",
  revision: 1,
  listeners: new Set<(event: AgentEvent) => void>(),
  cancelRun: vi.fn(async (_sessionId: string) => undefined),
}));

vi.mock("../backend/use-agent-backend", () => {
  const session = (): AgentSession => ({
    id: "s-1",
    title: "세션",
    subtitle: "gajae-bot",
    workspace: "/tmp/gajae-bot",
    runtime: "gjc",
    status: server.status,
    runRevision: 1,
    updatedAt: "10:00",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
  });
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/tmp/gajae-bot",
      }),
      listSessions: async () => [session()],
      getTranscript: async () => server.items.map((item) => ({ ...item })),
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) =>
        selectTranscriptPage(server.items, request),
      getTranscriptRevision: async () => String(server.revision),
      subscribe: (listener: (event: AgentEvent) => void) => {
        server.listeners.add(listener);
        return () => server.listeners.delete(listener);
      },
      markSessionRead: async () => undefined,
      getGoal: async () => ({ enabled: false, completed: 0, total: 0 }),
      cancelRun: server.cancelRun,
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
vi.mock("./sidebar", () => ({ Sidebar: () => null }));
vi.mock("./composer", () => ({
  Composer: () => createElement("form", { className: "composer" }, createElement("textarea")),
  subscribeComposerReleaseRetry: () => () => undefined,
  releaseQueuedSession: async () => undefined,
  prefillComposerDraft: () => undefined,
}));
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
  RecentRequestStrip: () => null,
  Transcript: () => null,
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
vi.mock("./repo-view", () => ({ RepoView: () => null }));
vi.mock("./parallel-view", () => ({ ParallelView: () => null }));
vi.mock("./project-list", () => ({ ProjectList: () => null }));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));

import App from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ask: TranscriptItem = {
  id: "shared-message-u1", kind: "message", sessionId: "s-1", role: "user", content: "고쳐 줘", createdAt: "10:00",
};
const call = (id: string, output = "1 failing"): TranscriptItem => ({
  id,
  kind: "tool",
  sessionId: "s-1",
  name: "Bash",
  description: "Run the tests",
  command: JSON.stringify({ command: "npm test" }),
  status: "completed",
  createdAt: "10:01",
  output,
});

describe("the repeated-call chip in the shell", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  const settle = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
  };
  const refresh = async (): Promise<void> => {
    server.revision += 1;
    await act(async () => {
      for (const listener of server.listeners) listener({ type: "transcript.invalidated", sessionId: "s-1" });
    });
    await settle();
  };
  const chip = (): Element | null => host!.querySelector(".repeat-call-chip");
  const mount = async (): Promise<void> => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    await settle();
  };

  beforeEach(() => {
    server.items = [ask, call("c1"), call("c2"), call("c3")];
    server.status = "running";
    server.revision = 1;
    server.cancelRun.mockClear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    server.listeners.clear();
  });

  it("shows while the turn runs, stops the run on 중단 and focuses the composer on 방향 알려주기", async () => {
    await mount();
    expect(chip()?.textContent).toContain("같은 호출을 반복 중");
    const [stop, steer] = [...chip()!.querySelectorAll<HTMLButtonElement>("button")];
    expect([stop?.textContent, steer?.textContent]).toEqual(["중단", "방향 알려주기"]);

    await act(async () => stop!.click());
    expect(server.cancelRun).toHaveBeenCalledWith("s-1");

    await act(async () => steer!.click());
    expect(document.activeElement).toBe(host!.querySelector(".composer textarea"));
  });

  it("goes away when the result changes", async () => {
    await mount();
    expect(chip()).not.toBeNull();
    server.items = [ask, call("c1"), call("c2"), call("c3", "all passing")];
    await refresh();
    expect(chip()).toBeNull();
  });

  it("is not shown once the turn has ended", async () => {
    server.status = "idle";
    await mount();
    expect(chip()).toBeNull();
  });
});
