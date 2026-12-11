/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPEN_SESSION_MESSAGE, readSessionFromHash, useRemotePushNavigation } from "./push-navigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.history.replaceState(null, "", "/");
});

function Probe({ open, source }: { open?: (sessionId: string) => void; source: EventTarget | null }) {
  useRemotePushNavigation(open, source);
  return null;
}

function mount(open: ((sessionId: string) => void) | undefined, source: EventTarget | null): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(Probe, { open, source })));
}

describe("readSessionFromHash", () => {
  it("reads a session ID and nothing that is not one", () => {
    expect(readSessionFromHash("#session=s-1")).toBe("s-1");
    expect(readSessionFromHash("#pair=ABCD2345")).toBeNull();
    expect(readSessionFromHash("#session=..%2Fetc")).toBeNull();
    expect(readSessionFromHash("")).toBeNull();
  });
});

describe("useRemotePushNavigation", () => {
  it("opens the session a cold start was given and clears it from the address", () => {
    window.history.replaceState(null, "", "/#session=s-42");
    const open = vi.fn();
    mount(open, null);
    expect(open).toHaveBeenCalledWith("s-42");
    expect(window.location.hash).toBe("");
  });

  it("opens the session the service worker names to an open window", () => {
    const source = new EventTarget();
    const open = vi.fn();
    mount(open, source);
    act(() => {
      source.dispatchEvent(new MessageEvent("message", { data: { type: OPEN_SESSION_MESSAGE, sessionId: "s-7" } }));
      source.dispatchEvent(new MessageEvent("message", { data: { type: "other", sessionId: "s-8" } }));
      source.dispatchEvent(new MessageEvent("message", { data: { type: OPEN_SESSION_MESSAGE, sessionId: "../x" } }));
    });
    expect(open.mock.calls).toEqual([["s-7"]]);
  });

  it("does nothing on the desktop, which has no remote bridge", () => {
    window.history.replaceState(null, "", "/#session=s-42");
    const source = new EventTarget();
    mount(undefined, source);
    expect(window.location.hash).toBe("#session=s-42");
  });
});
