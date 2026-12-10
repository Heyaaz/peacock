import { describe, expect, it } from "vitest";
import type { BrowserPaneAgentControl, BrowserPaneState } from "../../shared/mesh-ipc";
import {
  HANDOFF_RESULT_MS,
  handoffBanner,
  handoffHoldsBrowser,
  nextHandoff,
  resultLeftMs,
} from "./use-browser-handoff";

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

  it("keeps the line about an ended request for a while after it ended", () => {
    const ended = { ...request, state: "ended" as const, outcome: "declined" as const, endedAt: "2026-12-10T00:00:00.000Z" };
    const at = Date.parse(ended.endedAt);
    expect(resultLeftMs(ended, at + 1_000)).toBe(HANDOFF_RESULT_MS - 1_000);
    expect(resultLeftMs(ended, at + HANDOFF_RESULT_MS + 1)).toBe(0);
    expect(resultLeftMs(request, at)).toBe(0);
  });
});
