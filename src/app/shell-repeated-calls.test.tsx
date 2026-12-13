/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useImperativeHandle, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession, TranscriptItem } from "../backend/types";
import { composerSnapshots } from "./composer-session";

const composer = vi.hoisted(() => ({ steered: 0, hasInput: true }));

const server = vi.hoisted(() => {
  const sent: string[] = [];
  return {
    items: [] as TranscriptItem[],
    status: "running" as "running" | "idle",
    runRevision: 1,
    revision: 1,
    sent,
    listeners: new Set<(event: AgentEvent) => void>(),
    cancelRun: vi.fn(async (_sessionId: string) => undefined),
    sendMessage: vi.fn(async (_sessionId: string, input: { text: string }) => {
      sent.push(input.text);
      return "prompt" as const;
    }),
  };
});

vi.mock("../backend/use-agent-backend", () => {
  const session = (): AgentSession => ({
    id: "s-1",
    title: "세션",
    subtitle: "gajae-bot",
    workspace: "/tmp/gajae-bot",
    runtime: "gjc",
    status: server.status,
    runRevision: server.runRevision,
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
      usage: undefined,
      unsupportedActions: undefined,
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
      sendMessage: server.sendMessage,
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
  // the shell asks the composer for "tell the turn which way to go" through its handle
  Composer: ({ ref }: { ref?: Ref<{ focusForSteer: () => boolean }> }) => {
    useImperativeHandle(
      ref,
      () => ({
        focusForSteer: () => {
          composer.steered += 1;
          return composer.hasInput;
        },
      }),
      [],
    );
    return createElement("form", { className: "composer" }, createElement("textarea"));
  },
  subscribeComposerReleaseRetry: () => () => undefined,
  releaseQueuedSession: async () => undefined,
  prefillComposerDraft: () => undefined,
}));
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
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
const user = (id: string, content: string): TranscriptItem => ({
  id,
  kind: "message",
  sessionId: "s-1",
  role: "user",
  content,
  createdAt: "10:02",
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
  const emitSession = async (status: "running" | "idle"): Promise<void> => {
    server.status = status;
    const session: AgentSession = {
      id: "s-1",
      title: "세션",
      subtitle: "gajae-bot",
      workspace: "/tmp/gajae-bot",
      runtime: "gjc",
      status,
      runRevision: server.runRevision,
      updatedAt: "10:00",
      updatedAtMs: 1,
      pinned: false,
      unread: false,
      accent: "#ff8a34",
      ownership: "gajae",
      attachment: "attached",
    };
    await act(async () => {
      for (const listener of server.listeners)
        listener({ type: "session.updated", session });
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
    server.runRevision = 1;
    server.revision = 1;
    server.sent.length = 0;
    server.cancelRun.mockReset();
    server.cancelRun.mockResolvedValue(undefined);
    server.sendMessage.mockClear();
    composer.steered = 0;
    composer.hasInput = true;
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    server.listeners.clear();
    composerSnapshots.delete("s-1");
    delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
  });

  it("shows while the turn runs and stops the run on 중단", async () => {
    await mount();
    expect(chip()?.textContent).toContain("같은 호출을 반복 중");
    const [stop, steer] = [...chip()!.querySelectorAll<HTMLButtonElement>("button")];
    expect([stop?.textContent, steer?.textContent]).toEqual(["중단", "방향 알려주기"]);

    await act(async () => stop!.click());
    expect(server.cancelRun).toHaveBeenCalledWith("s-1");
  });

  const steerButton = (): HTMLButtonElement =>
    [...chip()!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "방향 알려주기")!;
  const input = (): HTMLTextAreaElement => host!.querySelector<HTMLTextAreaElement>(".composer textarea")!;

  it("asks the composer to steer on 방향 알려주기, and leaves the draft to it", async () => {
    await mount();
    await act(async () => steerButton().click());
    expect(composer.steered).toBe(1);
    // the chip no longer writes the textarea itself: the draft is the composer's
    expect(input().value).toBe("");
  });

  it("only focuses the input when the composer has none to steer through", async () => {
    composer.hasInput = false;
    await mount();
    await act(async () => steerButton().click());
    expect(composer.steered).toBe(1);
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe("");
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

  it("nudges once, then stops and asks for a summary when the same call continues", async () => {
    server.cancelRun.mockImplementation(async () => {
      server.status = "idle";
    });
    await mount();
    expect(server.sent[0]).toContain("/steer");
    expect(server.sent[0]).toContain("Peacock");

    // The nudge reaches the transcript, so the detector starts a new streak.
    server.items = [
      ask,
      call("c1"),
      call("c2"),
      call("c3"),
      user("auto-nudge", "Peacock 자동 점검"),
      call("c4"),
    ];
    await refresh();
    server.items = [...server.items, call("c5"), call("c6")];
    await refresh();

    expect(server.cancelRun).toHaveBeenCalledTimes(1);
    expect(server.cancelRun).toHaveBeenCalledWith("s-1");

    await emitSession("idle");
    expect(server.sent.at(-1)).toContain("Peacock 자동 요약 요청");
  });
});
