import { describe, expect, it, vi } from "vitest";
import { activateTerminalUrl } from "./terminal-links";

const click = (modifiers: { meta?: boolean; ctrl?: boolean; shift?: boolean } = {}) => ({
  metaKey: Boolean(modifiers.meta),
  ctrlKey: Boolean(modifiers.ctrl),
  shiftKey: Boolean(modifiers.shift),
});

describe("activateTerminalUrl", () => {
  it("does nothing for a click without Cmd or Ctrl, which is a click in the terminal", () => {
    const pane = vi.fn();
    const external = vi.fn();
    activateTerminalUrl(click(), "https://example.com", pane, external);
    activateTerminalUrl(click({ shift: true }), "https://example.com", pane, external);
    expect(pane).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
  });

  it("opens the browser pane on Cmd or Ctrl, and the system browser with Shift or without a pane", () => {
    const pane = vi.fn();
    const external = vi.fn();
    activateTerminalUrl(click({ meta: true }), "https://example.com/a", pane, external);
    activateTerminalUrl(click({ ctrl: true }), "https://example.com/b", pane, external);
    expect(pane.mock.calls).toEqual([["https://example.com/a"], ["https://example.com/b"]]);
    expect(external).not.toHaveBeenCalled();
    activateTerminalUrl(click({ meta: true, shift: true }), "https://example.com/c", pane, external);
    activateTerminalUrl(click({ meta: true }), "https://example.com/d", undefined, external);
    expect(external.mock.calls).toEqual([["https://example.com/c"], ["https://example.com/d"]]);
    expect(pane).toHaveBeenCalledTimes(2);
  });

  it("opens only http and https links, never a file or a script a program printed as a link", () => {
    const pane = vi.fn();
    const external = vi.fn();
    for (const uri of ["file:///etc/passwd", "javascript:alert(1)", "ssh://host", "x-apple.systempreferences:", "data:text/html,x"])
      activateTerminalUrl(click({ meta: true }), uri, pane, external);
    activateTerminalUrl(click({ meta: true }), "http://localhost:3000", pane, external);
    expect(pane.mock.calls).toEqual([["http://localhost:3000"]]);
    expect(external).not.toHaveBeenCalled();
  });
});
