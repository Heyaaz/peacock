/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BrowserPaneAgentControl,
  BrowserPaneAgentControlEntry,
  BrowserPaneDesktopBridge,
  BrowserPaneState,
} from "../../shared/mesh-ipc";
import {
  handoffBanner,
  handoffFromControls,
  handoffHoldsBrowser,
  nextHandoff,
  showsResult,
  useBrowserHandoff,
  type BrowserHandoffState,
} from "./use-browser-handoff";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const control = (extra: Partial<BrowserPaneAgentControl> = {}): BrowserPaneAgentControl => ({
  active: true,
  driver: "Coding agent",
  port: 4000,
  grantedAt: "2026-12-10T00:00:00.000Z",
  connectedClients: 1,
  control: "agent",
  ...extra,
});

const state = (agentControl?: BrowserPaneAgentControl, id = "pane"): BrowserPaneState => ({
  id,
  url: "https://example.com/",
  title: "Example",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  ...(agentControl ? { agentControl } : {}),
});

const request = {
  id: "r1",
  reason: "Sign in",
  kind: "sign-in" as const,
  url: "https://example.com/",
  title: "Example",
  requestedAt: "2026-12-10T00:00:00.000Z",
  state: "pending" as const,
};

describe("following the browser's handoff in the shell", () => {
  it("keeps the same handoff for a state that changes nothing about it", () => {
    const first = nextHandoff(undefined, state(control({ control: "help_requested", request })));
    expect(first).toMatchObject({ paneId: "pane", control: "help_requested", request: { id: "r1" } });
    const again = nextHandoff(first, { ...state(control({ control: "help_requested", request })), loading: true });
    expect(again).toBe(first);
    const taken = nextHandoff(again, state(control({ control: "human_control", request: { ...request, state: "human_control" } })));
    expect(taken).not.toBe(first);
    expect(taken?.control).toBe("human_control");
  });

  it("forgets the handoff when the pane's grant ends, but not for another pane's state", () => {
    const held = nextHandoff(undefined, state(control({ control: "human_control" })));
    expect(nextHandoff(held, state(undefined, "other"))).toBe(held);
    expect(nextHandoff(held, state(undefined))).toBeUndefined();
  });

  it("reads where the grants stand from main, the pane the person is wanted in first", () => {
    expect(handoffFromControls([])).toBeUndefined();
    expect(
      handoffFromControls([
        { id: "a", agentControl: control() },
        { id: "b", agentControl: control({ control: "help_requested", request }) },
      ]),
    ).toEqual({ paneId: "b", control: "help_requested", request });
    expect(handoffFromControls([{ id: "a", agentControl: control() }])).toEqual({ paneId: "a", control: "agent" });
  });

  it("puts up the banner only while the person is wanted and the pane is not on screen", () => {
    const asked = nextHandoff(undefined, state(control({ control: "help_requested", request })));
    const held = nextHandoff(undefined, state(control({ control: "human_control" })));
    const idle = nextHandoff(undefined, state(control()));
    expect(handoffBanner(asked, false)).toBe("help");
    expect(handoffBanner(asked, true)).toBeUndefined();
    expect(handoffBanner(held, false)).toBe("human");
    expect(handoffBanner(idle, false)).toBeUndefined();
    expect(handoffBanner(undefined, false)).toBeUndefined();
    expect(handoffHoldsBrowser(asked)).toBe(true);
    expect(handoffHoldsBrowser(held)).toBe(true);
    expect(handoffHoldsBrowser(idle)).toBe(false);
  });

  it("keeps the line about an ended request until the next request, the next take, or its close", () => {
    const ended = { ...request, state: "ended" as const, outcome: "declined" as const, endedAt: "2026-12-10T00:00:00.000Z" };
    expect(showsResult("agent", ended, undefined)).toBe(true);
    expect(showsResult("agent", ended, "r1")).toBe(false);
    expect(showsResult("agent", { ...ended, superseded: true }, undefined)).toBe(false);
    expect(showsResult("human_control", ended, undefined)).toBe(false);
    expect(showsResult("help_requested", request, undefined)).toBe(false);
    expect(showsResult("agent", undefined, undefined)).toBe(false);
  });
});

describe("useBrowserHandoff", () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  function fakeBridge(entries: BrowserPaneAgentControlEntry[]) {
    const listeners = new Set<(state: BrowserPaneState) => void>();
    let answer: (value: BrowserPaneAgentControlEntry[]) => void = () => undefined;
    const bridge = {
      onState: (listener: (state: BrowserPaneState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      agentControls: () =>
        new Promise<BrowserPaneAgentControlEntry[]>((resolve) => {
          answer = resolve;
        }),
    } as unknown as BrowserPaneDesktopBridge;
    return {
      bridge,
      send: (next: BrowserPaneState) => listeners.forEach((listener) => listener(next)),
      answer: () => answer(entries),
      listening: () => listeners.size,
    };
  }

  function mount(bridge: BrowserPaneDesktopBridge) {
    const seen: BrowserHandoffState[] = [];
    function Probe() {
      seen.push(useBrowserHandoff(bridge));
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(createElement(Probe)));
    return seen;
  }

  it("picks up a request made before the window loaded, then follows the states after it", async () => {
    const fake = fakeBridge([{ id: "pane", agentControl: control({ control: "help_requested", request }) }]);
    const seen = mount(fake.bridge);
    expect(seen.at(-1)?.handoff).toBeUndefined();
    await act(async () => fake.answer());
    expect(seen.at(-1)?.handoff).toMatchObject({ paneId: "pane", control: "help_requested", request: { id: "r1" } });
    act(() => fake.send(state(control({ control: "human_control", request: { ...request, state: "human_control" } }))));
    expect(seen.at(-1)?.handoff?.control).toBe("human_control");
    act(() => root?.unmount());
    root = undefined;
    expect(fake.listening()).toBe(0);
  });

  it("keeps the closed result line's request, for every pane it draws", () => {
    const fake = fakeBridge([]);
    const seen = mount(fake.bridge);
    expect(seen.at(-1)?.dismissedResult).toBeUndefined();
    act(() => seen.at(-1)!.dismissResult("r1"));
    expect(seen.at(-1)?.dismissedResult).toBe("r1");
    const ended = { ...request, state: "ended" as const, outcome: "declined" as const };
    expect(showsResult("agent", ended, seen.at(-1)?.dismissedResult)).toBe(false);
  });
});
