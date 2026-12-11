/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession } from "../backend/types";

/**
 * A phone's shell (design M6): the panel list offers this Mac's session folder, read through the
 * host by relative paths, and the composer gets the host's `@` names.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  composer: null as null | Record<string, unknown>,
  listSessionFiles: null as null | ReturnType<typeof import("vitest").vi.fn>,
}));

vi.mock("../backend/use-agent-backend", async () => {
  const { vi: mock } = await import("vitest");
  const session: AgentSession = {
    id: "s-1",
    title: "세션",
    subtitle: "",
    workspace: "/Users/me/gajae-bot",
    runtime: "gjc",
    status: "idle",
    updatedAt: "10:00",
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
  };
  probe.listSessionFiles = mock.fn(async (_sessionId: string, directory: string) => ({
    directory,
    entries: [{ name: "README.md", path: "README.md", kind: "file" as const }],
  }));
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
        workspace: "/Users/me/gajae-bot",
      }),
      listSessions: async () => [session],
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) => selectTranscriptPage([], request),
      subscribe: (_listener: (event: AgentEvent) => void) => () => undefined,
      listSessionFiles: probe.listSessionFiles,
      readSessionFile: async () => ({ path: "README.md", name: "README.md", kind: "text" as const, size: 2, text: "hi" }),
      listMentionFiles: async () => ({ files: ["README.md"], truncated: false, source: "git" as const }),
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
  Composer: (props: Record<string, unknown>) => {
    probe.composer = props;
    return null;
  },
  subscribeComposerReleaseRetry: () => () => undefined,
  releaseQueuedSession: async () => undefined,
  prefillComposerDraft: () => undefined,
}));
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

describe("files on a phone", () => {
  it("opens the session's folder from the panel list, read through the host from its top", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(App));
    });
    const toggle = await vi.waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('button[aria-label="패널 열기·닫기"]');
      expect(found).not.toBeNull();
      return found!;
    });
    await act(async () => toggle.click());
    const files = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>(".panel-launcher button")].find((button) =>
        button.textContent?.includes("파일 열기"),
      );
      expect(found).toBeDefined();
      return found!;
    });
    await act(async () => files.click());
    // the pane is loaded on first use; its module and its first listing land inside act
    for (let attempt = 0; attempt < 40 && !document.querySelector(".file-pane__name"); attempt += 1)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    expect(document.querySelector(".file-pane__name")?.textContent).toBe("README.md");
    expect(probe.listSessionFiles).toHaveBeenCalledWith("s-1", "");
    expect(document.querySelector(".file-pane__path")?.textContent).toBe("gajae-bot");
    expect(document.body.textContent).not.toContain("/Users/me/gajae-bot/");
    expect(typeof probe.composer?.listMentionFiles).toBe("function");
  });
});
