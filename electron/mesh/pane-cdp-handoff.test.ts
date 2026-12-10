import { describe, expect, it } from "vitest";
import {
  HELP_REASON_MAX,
  HELP_TITLE_MAX,
  HELP_WAIT_MAX_MS,
  INITIAL_HANDOFF,
  cleanReason,
  cleanTitle,
  controlEvent,
  decline,
  expire,
  expiryDelay,
  handBack,
  helpKindOf,
  helpReply,
  holds,
  isPersonInput,
  movedOn,
  personInput,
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
  it("keeps a reason or a title to one plain, bounded line with nothing hidden in it", () => {
    expect(cleanReason("  Sign in\n\twith\u0000 Google\u202e  ")).toBe("Sign in with Google");
    expect(cleanReason("pay\u200bpal \u2066evil\u2069 \u061cx\ufeff\u2060\u200d")).toBe("paypal evil x");
    expect(cleanReason(42)).toBe("");
    const long = cleanReason("가".repeat(HELP_REASON_MAX + 50));
    expect([...long]).toHaveLength(HELP_REASON_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect([...cleanTitle("t".repeat(HELP_TITLE_MAX * 2))]).toHaveLength(HELP_TITLE_MAX);
    expect(cleanTitle("Bank\u202e nigis")).toBe("Bank nigis");
    expect(helpKindOf("captcha")).toBe("captcha");
    expect(helpKindOf("<script>")).toBe("other");
    expect(waitOf(-5)).toBe(0);
    expect(waitOf("1000")).toBe(0);
    expect(waitOf(10 * HELP_WAIT_MAX_MS)).toBe(HELP_WAIT_MAX_MS);
  });

  it("takes the page off the agent the moment it asks, and joins an open request", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1", "Captcha"), start, 0, timing);
    expect(asked).toMatchObject({ control: "help_requested", epoch: 1, frozen: start });
    expect(holds(asked.control)).toBe(true);
    expect(holds("agent")).toBe(false);
    const joined = requestHelp(asked, ask("r2", "Other"), login, 5, timing);
    expect(joined).toBe(asked);
    const taken = takeControl(asked, login, 10);
    expect(requestHelp(taken, ask("r3"), login, 20, timing)).toBe(taken);
  });

  it("marks a request taken without moving the epoch or the frozen page again", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    const taken = takeControl(asked, login, 10);
    expect(taken).toMatchObject({ control: "human_control", epoch: 1, frozen: start });
    expect(helpReply(taken, "r1", 10, timing)).toEqual({ requestId: "r1", state: "human_control", control: "human_control" });
    expect(takeControl(taken, login, 11)).toBe(taken);
  });

  it("makes the page the person's when they start typing or clicking on it while the agent waits", () => {
    for (const type of ["keyDown", "rawKeyDown", "char", "mouseDown", "touchStart"]) {
      expect(isPersonInput(type)).toBe(true);
    }
    // scrolling to read the page leaves 거절 on the card
    for (const type of ["mouseMove", "mouseEnter", "mouseLeave", "keyUp", "mouseUp", "mouseWheel", "gestureScrollBegin", "undefined"]) {
      expect(isPersonInput(type)).toBe(false);
    }
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    const typed = personInput(asked, login, 5);
    expect(typed).toMatchObject({ control: "human_control", epoch: 1, frozen: start, request: { acceptedAt: 5 } });
    expect(expiryDelay(typed, 5, timing)).toBeUndefined();
    expect(expire(typed, login, 1_000_000, timing)).toBe(typed);
    // the agent driving, or the person already holding the page: input changes nothing
    expect(personInput(INITIAL_HANDOFF, start, 0)).toBe(INITIAL_HANDOFF);
    expect(personInput(typed, start, 6)).toBe(typed);
    const declined = decline(requestHelp(INITIAL_HANDOFF, ask("r2"), start, 0, timing), start, 1, timing);
    expect(personInput(declined, start, 2)).toBe(declined);
  });

  it("times out only an unanswered request, and lets the agent back on", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 1_000, timing);
    expect(expiryDelay(asked, 4_000, timing)).toBe(7_000);
    expect(expire(asked, login, 10_999, timing)).toBe(asked);
    const expired = expire(asked, login, 11_000, timing);
    expect(expired.control).toBe("agent");
    expect(expired.frozen).toBeUndefined();
    expect(helpReply(expired, "r1", 11_000, timing)).toEqual({
      requestId: "r1",
      state: "ended",
      control: "agent",
      outcome: "expired",
      url: login.url,
      title: login.title,
      reattach: true,
    });

    const taken = takeControl(asked, login, 2_000);
    expect(expiryDelay(taken, 2_000, timing)).toBeUndefined();
    expect(expire(taken, login, 1_000_000, timing)).toBe(taken);
  });

  it("bumps the epoch and freezes the page when a person takes it unasked", () => {
    const taken = takeControl(INITIAL_HANDOFF, start, 0);
    expect(taken).toMatchObject({ control: "human_control", epoch: 1, frozen: start });
    expect(taken.request).toBeUndefined();
    // asked while held: the request starts taken
    const asked = requestHelp(taken, ask("r1"), start, 5, timing);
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
    expect(decline(INITIAL_HANDOFF, start, 0, timing)).toBe(INITIAL_HANDOFF);
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    expect(decline(takeControl(asked, start, 1), start, 2, timing).control).toBe("human_control");
    const declined = decline(asked, login, 100, timing);
    expect(declined.control).toBe("agent");
    expect(declined.frozen).toBeUndefined();
    expect(requestHelp(declined, ask("r2"), start, 1_000, timing)).toBe(declined);
    expect(helpReply(declined, "r1", 1_000, timing)).toMatchObject({
      outcome: "declined",
      retryAfterMs: 1_100,
      reattach: true,
      url: login.url,
    });
    const after = requestHelp(declined, ask("r2"), start, 2_100, timing);
    expect(after.request?.id).toBe("r2");
    expect(after.cooldownUntil).toBeUndefined();
    expect(helpReply(after, "r1", 2_100, timing)).toBeUndefined();
  });

  it("lets a person who holds the page take a request during the cooldown", () => {
    const declined = decline(requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing), start, 10, timing);
    const held = takeControl(declined, start, 20);
    const asked = requestHelp(held, ask("r2"), start, 30, timing);
    expect(asked.request).toMatchObject({ id: "r2", acceptedAt: 30 });
    expect(asked.control).toBe("human_control");
  });

  it("tells a held reply when its request moves on", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    expect(movedOn(asked, "r1", "pending")).toBe(false);
    expect(movedOn(takeControl(asked, start, 1), "r1", "pending")).toBe(true);
    expect(movedOn(INITIAL_HANDOFF, "r1", "pending")).toBe(true);
  });

  it("describes each transition to the agent's clients", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    expect(controlEvent(INITIAL_HANDOFF, asked, start, 0, timing)).toMatchObject({
      control: "help_requested",
      requestId: "r1",
      state: "pending",
    });
    expect(controlEvent(asked, decline(asked, login, 1, timing), login, 1, timing)).toMatchObject({
      control: "agent",
      outcome: "declined",
      reattach: true,
      url: login.url,
      title: login.title,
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
    // a take without a request does not bring up the last, ended one, and the window stops showing it
    const retaken = takeControl(back, login, 3);
    expect(retaken.request?.superseded).toBe(true);
    expect(requestView(retaken)).toMatchObject({ id: "r1", state: "ended", superseded: true });
    expect(controlEvent(back, retaken, login, 3, timing)).toEqual({ control: "human_control" });
    expect(controlEvent(retaken, handBack(retaken, start, 4), start, 4, timing)).toEqual({
      control: "agent",
      reattach: true,
      url: start.url,
      title: start.title,
    });
  });

  it("shows the window the request with readable times", () => {
    const asked = requestHelp(INITIAL_HANDOFF, ask("r1"), start, 0, timing);
    expect(requestView(asked)).toEqual({
      id: "r1",
      reason: "Sign in",
      kind: "sign-in",
      url: start.url,
      title: start.title,
      requestedAt: "1970-01-01T00:00:00.000Z",
      state: "pending",
    });
    expect(requestView(decline(asked, start, 1_000, timing))).toMatchObject({
      state: "ended",
      outcome: "declined",
      endedAt: "1970-01-01T00:00:01.000Z",
    });
    expect(requestView(INITIAL_HANDOFF)).toBeUndefined();
  });
});
