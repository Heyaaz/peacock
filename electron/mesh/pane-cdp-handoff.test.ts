import { describe, expect, it } from "vitest";
import {
  HELP_REASON_MAX,
  HELP_WAIT_MAX_MS,
  INITIAL_HANDOFF,
  cleanReason,
  controlEvent,
  decline,
  expire,
  expiryDelay,
  handBack,
  helpKindOf,
  helpReply,
  movedOn,
  requestHelp,
  requestView,
  takeControl,
  waitOf,
  type HandoffTiming,
} from "./pane-cdp-handoff.js";

const timing: HandoffTiming = { responseMs: 10_000, cooldownMs: 2_000 };
const start = { url: "https://app.example.com/", title: "App" };
const login = { url: "https://accounts.example.com/", title: "Sign in" };
const ask = (id: string, reason = "Sign in") => ({ id, reason, kind: "sign-in" as const, ...start });

describe("pane-cdp-handoff", () => {
  it("keeps a reason to one plain, bounded line", () => {
    expect(cleanReason("  Sign in\n\twith\u0000 Google\u202e  ")).toBe("Sign in with Google");
    expect(cleanReason(42)).toBe("");
    const long = cleanReason("가".repeat(HELP_REASON_MAX + 50));
    expect([...long]).toHaveLength(HELP_REASON_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(helpKindOf("captcha")).toBe("captcha");
    expect(helpKindOf("<script>")).toBe("other");
    expect(waitOf(-5)).toBe(0);
    expect(waitOf("1000")).toBe(0);
    expect(waitOf(10 * HELP_WAIT_MAX_MS)).toBe(HELP_WAIT_MAX_MS);
  });

  it("joins an open request and keeps the first one's words", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1", "Captcha"), 0, timing);
    expect(asked.control).toBe("help_requested");
    const joined = requestHelp(asked, ask("r2", "Other"), 5, timing);
    expect(joined).toBe(asked);
    const taken = takeControl(asked, login, 10);
    expect(requestHelp(taken, ask("r3"), 20, timing)).toBe(taken);
  });

  it("times out only an unanswered request", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), 1_000, timing);
    expect(expiryDelay(asked, 4_000, timing)).toBe(7_000);
    expect(expire(asked, 10_999, timing)).toBe(asked);
    const expired = expire(asked, 11_000, timing);
    expect(expired.control).toBe("agent");
    expect(helpReply(expired, "r1", 11_000, timing)).toEqual({
      requestId: "r1",
      state: "ended",
      control: "agent",
      outcome: "expired",
    });
    // too late to take it for this request: the person still can, but asked for nothing
    expect(takeControl(expired, login, 12_000).request?.outcome).toBe("expired");

    const taken = takeControl(asked, login, 2_000);
    expect(expiryDelay(taken, 2_000, timing)).toBeUndefined();
    expect(expire(taken, 1_000_000, timing)).toBe(taken);
  });

  it("bumps the epoch and freezes the page when a person takes it, asked or not", () => {
    const taken = takeControl(INITIAL_HANDOFF, start, 0);
    expect(taken).toMatchObject({ control: "human_control", epoch: 1, frozen: start });
    expect(taken.request).toBeUndefined();
    // asked while held: the request starts taken
    const asked = requestHelp(taken, ask("r1"), 5, timing);
    expect(helpReply(asked, "r1", 5, timing)).toMatchObject({ state: "human_control", control: "human_control" });
    const back = handBack(asked, login, 9);
    expect(back.frozen).toBeUndefined();
    expect(back.epoch).toBe(1);
    expect(helpReply(back, "r1", 9, timing)).toEqual({
      requestId: "r1",
      state: "ended",
      control: "agent",
      outcome: "handed-back",
      url: login.url,
      title: login.title,
      reattach: true,
    });
    expect(takeControl(back, start, 20).epoch).toBe(2);
  });

  it("declines only an open request, then answers with the decline until the cooldown passes", () => {
    expect(decline(INITIAL_HANDOFF, 0, timing)).toBe(INITIAL_HANDOFF);
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), 0, timing);
    expect(decline(takeControl(asked, start, 1), 2, timing).control).toBe("human_control");
    const declined = decline(asked, 100, timing);
    expect(declined.control).toBe("agent");
    expect(requestHelp(declined, ask("r2"), 1_000, timing)).toBe(declined);
    expect(helpReply(declined, "r1", 1_000, timing)).toMatchObject({ outcome: "declined", retryAfterMs: 1_100 });
    const after = requestHelp(declined, ask("r2"), 2_100, timing);
    expect(after.request?.id).toBe("r2");
    expect(after.cooldownUntil).toBeUndefined();
    expect(helpReply(after, "r1", 2_100, timing)).toBeUndefined();
  });

  it("tells a held reply when its request moves on", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), 0, timing);
    expect(movedOn(asked, "r1", "pending")).toBe(false);
    expect(movedOn(takeControl(asked, start, 1), "r1", "pending")).toBe(true);
    expect(movedOn(INITIAL_HANDOFF, "r1", "pending")).toBe(true);
  });

  it("describes each transition to the agent's clients", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), 0, timing);
    expect(controlEvent(INITIAL_HANDOFF, asked, start, 0, timing)).toMatchObject({
      control: "help_requested",
      requestId: "r1",
      state: "pending",
    });
    const taken = takeControl(asked, start, 1);
    expect(controlEvent(asked, taken, start, 1, timing)).toMatchObject({ control: "human_control", requestId: "r1" });
    const back = handBack(taken, login, 2);
    expect(controlEvent(taken, back, login, 2, timing)).toMatchObject({
      control: "agent",
      outcome: "handed-back",
      reattach: true,
      url: login.url,
    });
    // a take without a request does not bring up the last, ended one
    const retaken = takeControl(back, login, 3);
    expect(controlEvent(back, retaken, login, 3, timing)).toEqual({ control: "human_control" });
    expect(controlEvent(retaken, handBack(retaken, start, 4), start, 4, timing)).toEqual({
      control: "agent",
      reattach: true,
      url: start.url,
      title: start.title,
    });
  });

  it("shows the window the request with readable times", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), 0, timing);
    expect(requestView(asked)).toEqual({
      id: "r1",
      reason: "Sign in",
      kind: "sign-in",
      url: start.url,
      title: start.title,
      requestedAt: "1970-01-01T00:00:00.000Z",
      state: "pending",
    });
    expect(requestView(decline(asked, 1_000, timing))).toMatchObject({
      state: "ended",
      outcome: "declined",
      endedAt: "1970-01-01T00:00:01.000Z",
    });
    expect(requestView(INITIAL_HANDOFF)).toBeUndefined();
  });
});
