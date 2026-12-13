/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBackend } from "../backend/agent-backend";
import type { AgentSession } from "../backend/types";
import { useInbox } from "./use-inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function claudeTerminal(unread: boolean): AgentSession {
  return {
    id: "claude-1",
    title: "Claude",
    workspace: "/repo",
    status: "idle",
    unread,
    agentKind: "claude",
    runtime: "herdr",
    updatedAt: "now",
  } as unknown as AgentSession;
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});

describe("useInbox", () => {
  it("marks a terminal-first session read when its finished turn lands on screen", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const markSessionRead = vi.fn(() => Promise.resolve());
    const backend = { markSessionRead } as unknown as AgentBackend;
    const host = document.createElement("div");
    const root = createRoot(host);
    cleanup = () => act(() => root.unmount());
    function Probe({ session }: { session: AgentSession }) {
      useInbox(backend, session.id, "conversation", session, [session], vi.fn(), vi.fn());
      return null;
    }
    await act(async () => root.render(createElement(Probe, { session: claudeTerminal(false) })));
    expect(markSessionRead).toHaveBeenCalledTimes(1);
    // Claude finishes a turn while the person is looking at its terminal.
    await act(async () => root.render(createElement(Probe, { session: claudeTerminal(true) })));
    expect(markSessionRead).toHaveBeenCalledTimes(2);
    expect(markSessionRead).toHaveBeenLastCalledWith("claude-1");
  });

  it("is fed the selection, which a terminal-first session keeps, not the chat id it lacks", () => {
    const shell = readFileSync(path.join(import.meta.dirname, "shell.tsx"), "utf8");
    expect(shell).toMatch(/useInbox\(\s*backend,\s*selectedId,/u);
  });
});
