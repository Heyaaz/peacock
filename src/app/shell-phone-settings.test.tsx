/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A remote client's backend: it has a remote access bridge and no desktop preload.
vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      // the actions a phone still cannot reach; the Proxy below would answer this with a function
      usage: undefined,
      unsupportedActions: new Set(["removeSession", "forkSession", "resumeSession", "compactSession", "cycleThinking", "goalControl", "gitWrite"]),
      remoteAccess: {
        getStatus: async () => ({ state: "connected" as const, permission: "control" as const, deviceName: "iPhone" }),
        subscribe: () => () => undefined,
        pair: async () => undefined,
        forget: () => undefined,
        refresh: async () => undefined,
      },
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => [],
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) => selectTranscriptPage([], request),
      subscribe: (_listener: (event: AgentEvent) => void) => () => undefined,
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
vi.mock("./settings", () => ({ SettingsDialog: () => createElement("div", { className: "host-settings-probe" }) }));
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
  window.localStorage.clear();
});

describe("Settings on a phone", () => {
  it("opens the phone's own sheet from the sidebar, on the density this phone kept", async () => {
    window.localStorage.setItem("gajae:remote.tool-view-mode", "detailed");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    const button = await vi.waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('.sidebar button[title="설정"], button[title="설정"]');
      expect(found).not.toBeNull();
      return found!;
    });
    await act(async () => button.click());
    const sheet = document.querySelector(".phone-settings-sheet");
    expect(sheet).not.toBeNull();
    expect(document.querySelector(".host-settings-probe")).toBeNull();
    const detailed = [...sheet!.querySelectorAll<HTMLButtonElement>('[aria-label="대화 표시 방식"] button')].find(
      (option) => option.textContent === "상세",
    );
    expect(detailed?.getAttribute("aria-checked")).toBe("true");
    // a choice in the sheet is kept for the next visit
    const basic = [...sheet!.querySelectorAll<HTMLButtonElement>('[aria-label="대화 표시 방식"] button')].find(
      (option) => option.textContent === "요약",
    )!;
    await act(async () => basic.click());
    expect(window.localStorage.getItem("gajae:remote.tool-view-mode")).toBe("basic");
    await act(async () => sheet!.querySelector<HTMLButtonElement>('button[aria-label="닫기"]')!.click());
    expect(document.querySelector(".phone-settings-sheet")).toBeNull();
  });
});
