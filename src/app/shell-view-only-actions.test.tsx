/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import type { AgentEvent, AgentSession } from "../backend/types";

/**
 * A phone paired to watch: whatever its backend could start, rename or change, the host would refuse it, so
 * the rail and the composer draw none of it. The phone's own settings sheet stays.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({ permission: "view" as "view" | "control" }));

const SESSION: AgentSession = {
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
};

vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      remoteAccess: {
        getStatus: async () => ({ state: "connected" as const, permission: probe.permission, deviceName: "iPhone" }),
        subscribe: () => () => undefined,
        pair: async () => undefined,
        forget: () => undefined,
        refresh: async () => undefined,
      },
      // the remote backend after the merge: new sessions, titles, model and effort are its own
      unsupportedActions: new Set(["removeSession", "forkSession", "resumeSession", "compactSession", "cycleThinking", "goalControl", "gitWrite"]),
      usage: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => [{ ...SESSION }],
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) => selectTranscriptPage([], request),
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
  probe.permission = "view";
  window.localStorage.clear();
});

async function mount(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  await vi.waitFor(() => expect(host!.querySelector(".session-row")).not.toBeNull());
  await vi.waitFor(() => expect(host!.querySelector(".composer")).not.toBeNull());
  return host;
}

async function rowMenu(node: HTMLElement): Promise<string[]> {
  await act(async () => {
    node
      .querySelector(".session-row")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8, clientY: 8 }));
  });
  return [...node.querySelectorAll(".session-context-menu button")].map((button) => button.textContent!.trim());
}

describe("a view-only phone", () => {
  it("draws no new-session, rename or model control, and keeps its own settings", async () => {
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector(".composer textarea")?.getAttribute("placeholder")).toBe("보기 전용 기기입니다"));
    expect(node.querySelector('button[title="새 세션"]')).toBeNull();
    expect(await rowMenu(node)).not.toContain("이름 변경");
    expect(node.querySelector(".workspace-switcher")).toBeNull();
    expect(node.querySelector(".composer-model > button")).toBeNull();
    expect(node.querySelector('.sidebar-footer button[title="설정"]')).not.toBeNull();
  });

  it("draws them for a phone that may control the host", async () => {
    probe.permission = "control";
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector('.sidebar-actions button[title="새 세션"]')).not.toBeNull());
    expect(await rowMenu(node)).toContain("이름 변경");
  });
});
