import { describe, expect, it } from "vitest";
import {
  appearedAt,
  approveChoice,
  rejectChoice,
  choiceForDigit,
  clickMayAnswer,
  hasSettled,
  defaultChoice,
  observeTop,
  OWN_SCROLL_MS,
  pickedChoice,
  SETTLE_MS,
  stepChoice,
} from "./approval-choice";

describe("choiceForDigit", () => {
  it("names the choice by its number", () => {
    expect(choiceForDigit("1", 3)).toBe(0);
    expect(choiceForDigit("3", 3)).toBe(2);
  });

  it("ignores a number the card has no choice for, zero and anything that is not a digit", () => {
    expect(choiceForDigit("4", 3)).toBeUndefined();
    expect(choiceForDigit("0", 3)).toBeUndefined();
    expect(choiceForDigit("a", 3)).toBeUndefined();
    expect(choiceForDigit("10", 12)).toBeUndefined();
    expect(choiceForDigit("1", 0)).toBeUndefined();
  });
});

describe("stepChoice", () => {
  it("moves down and up, wrapping at the ends", () => {
    expect(stepChoice(0, 3, "ArrowDown")).toBe(1);
    expect(stepChoice(2, 3, "ArrowDown")).toBe(0);
    expect(stepChoice(0, 3, "ArrowUp")).toBe(2);
    expect(stepChoice(2, 3, "ArrowUp")).toBe(1);
  });

  it("stays put for any other key or an empty card", () => {
    expect(stepChoice(1, 3, "ArrowLeft")).toBe(1);
    expect(stepChoice(0, 0, "ArrowDown")).toBe(0);
  });
});

const choice = (optionId: string, kind: string) => ({ optionId, kind });

describe("defaultChoice", () => {
  it("starts on the narrowest allow, wherever the runtime lists it", () => {
    expect(defaultChoice([choice("a", "allow_once"), choice("b", "allow_session"), choice("c", "reject_once")])).toBe(0);
    expect(
      defaultChoice([
        choice("folder", "allow_session"),
        choice("folder-always", "allow_always"),
        choice("once", "allow_once"),
        choice("deny", "reject_once"),
      ]),
    ).toBe(2);
  });

  it("starts on the first choice when there is no this-time-only allow", () => {
    expect(defaultChoice([choice("a", "allow_always"), choice("b", "reject_once")])).toBe(0);
    expect(defaultChoice([choice("a", "reject_once"), choice("b", "allow_session")])).toBe(0);
    expect(defaultChoice([])).toBe(0);
  });

  it("never starts on a rejection that is listed before the allow", () => {
    expect(defaultChoice([choice("no", "reject_once"), choice("yes", "allow_once")])).toBe(1);
  });
});

describe("pickedChoice", () => {
  const offered = [choice("a", "allow_session"), choice("b", "allow_once")];

  it("starts on the default", () => {
    expect(pickedChoice(offered, undefined)).toBe(1);
    expect(pickedChoice([choice("a", "allow_always")], undefined)).toBe(0);
  });

  it("keeps the person's pick while it is offered, even the broad one, and falls back to the default when it is gone", () => {
    expect(pickedChoice(offered, "a")).toBe(0);
    expect(pickedChoice(offered, "b")).toBe(1);
    expect(pickedChoice(offered, "gone")).toBe(1);
  });
});

describe("settle tracking", () => {
  it("holds a card that has just appeared for the settle interval", () => {
    const state = appearedAt(1_000);
    expect(hasSettled(state, 1_000 + SETTLE_MS - 1)).toBe(false);
    expect(hasSettled(state, 1_000 + SETTLE_MS)).toBe(true);
  });

  it("restarts the hold when the card moves on its own", () => {
    let state = observeTop(appearedAt(0), 400, 0, false);
    state = observeTop(state, 400, 500, false);
    expect(hasSettled(state, 500)).toBe(true);
    state = observeTop(state, 340, 600, false);
    expect(hasSettled(state, 600 + SETTLE_MS - 1)).toBe(false);
    expect(hasSettled(state, 600 + SETTLE_MS)).toBe(true);
  });

  it("does not restart the hold for the person's own scrolling", () => {
    let state = observeTop(appearedAt(0), 400, 0, false);
    state = observeTop(state, 380, 600, true);
    expect(hasSettled(state, 600)).toBe(true);
  });

  it("does not read a subpixel difference as a move", () => {
    let state = observeTop(appearedAt(0), 400, 0, false);
    state = observeTop(state, 400.3, 600, false);
    expect(hasSettled(state, 600)).toBe(true);
  });

  it("keeps the later hold when a move comes while one is running", () => {
    let state = observeTop(appearedAt(0), 400, 0, false);
    state = observeTop(state, 300, 100, false);
    state = observeTop(state, 250, 200, false);
    expect(hasSettled(state, 200 + SETTLE_MS - 1)).toBe(false);
    expect(OWN_SCROLL_MS).toBeLessThan(SETTLE_MS);
  });
});

describe("clickMayAnswer", () => {
  it("holds a pointer click until the card has settled", () => {
    expect(clickMayAnswer(1, false)).toBe(false);
    expect(clickMayAnswer(1, true)).toBe(true);
  });

  it("never holds back a key press on the focused button", () => {
    expect(clickMayAnswer(0, false)).toBe(true);
  });
});

describe("approveChoice (⌘↵)", () => {
  it("answers 이번만 허용 even when a folder or session grant is listed before it", () => {
    expect(
      approveChoice([
        choice("folder", "allow_session"),
        choice("folder-always", "allow_always"),
        choice("once", "allow_once"),
        choice("deny", "reject_once"),
      ]),
    ).toBe(2);
    expect(approveChoice([choice("once", "allow_once"), choice("session", "allow_session")])).toBe(0);
  });

  it("is the card's own starting choice, so the shortcut and the card's Enter agree", () => {
    const lists = [
      [choice("a", "allow_session"), choice("b", "allow_once")],
      [choice("a", "reject_once"), choice("b", "allow_once")],
      [choice("a", "allow_always"), choice("b", "reject_once")],
    ];
    for (const options of lists) expect(approveChoice(options)).toBe(defaultChoice(options));
  });

  it("answers nothing when the card does not start on an allow", () => {
    expect(approveChoice([choice("a", "reject_once"), choice("b", "allow_session")])).toBeUndefined();
    expect(approveChoice([choice("a", "reject_once")])).toBeUndefined();
    expect(approveChoice([])).toBeUndefined();
  });
});

describe("rejectChoice (⌘⌫)", () => {
  it("answers 거절 for this call before a standing refusal", () => {
    expect(rejectChoice([choice("never", "reject_always"), choice("no", "reject_once"), choice("ok", "allow_once")])).toBe(1);
  });

  it("falls back to the first refusal, and to nothing when there is none", () => {
    expect(rejectChoice([choice("ok", "allow_once"), choice("never", "reject_always")])).toBe(1);
    expect(rejectChoice([choice("ok", "allow_once")])).toBeUndefined();
  });
});
