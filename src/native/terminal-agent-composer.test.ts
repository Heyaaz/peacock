// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  followTerminalComposition,
  onTerminalDraftChange,
  setTerminalDraft,
  terminalDraftActive,
} from "./terminal-agent-composer";

afterEach(() => vi.useRealTimers());

describe("terminal drafts outside the terminal input", () => {
  it("is a draft while the chat composer holds text or the input method composes", () => {
    vi.useFakeTimers();
    const changed: string[] = [];
    const stop = onTerminalDraftChange((sessionId) => changed.push(sessionId));
    setTerminalDraft("terminal-a", "chat", true);
    expect(terminalDraftActive("terminal-a")).toBe(true);
    setTerminalDraft("terminal-a", "chat", false);
    expect(terminalDraftActive("terminal-a")).toBe(false);

    const host = document.createElement("div");
    const release = followTerminalComposition(host, () => "terminal-b");
    host.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(terminalDraftActive("terminal-b")).toBe(true);
    host.dispatchEvent(new CompositionEvent("compositionend"));
    expect(terminalDraftActive("terminal-b")).toBe(true);
    vi.advanceTimersByTime(500);
    expect(terminalDraftActive("terminal-b")).toBe(false);

    host.dispatchEvent(new CompositionEvent("compositionstart"));
    release();
    vi.advanceTimersByTime(500);
    expect(terminalDraftActive("terminal-b")).toBe(false);
    expect(changed).toEqual(["terminal-a", "terminal-a", "terminal-b", "terminal-b", "terminal-b", "terminal-b"]);
    stop();
  });
});
