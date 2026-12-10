/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PANEL_WIDTH,
  HANDLE_WIDTH,
  KEY_STEP,
  MIN_MAIN_WIDTH,
  MIN_PANEL_WIDTH,
  clampPanelWidth,
  clearStoredPanelWidth,
  maxPanelWidth,
  panelFitsBeside,
  panelLayout,
  parseStoredWidth,
  readStoredPanelWidth,
  resolvePanelWidth,
  widthForKey,
  widthFromPointer,
  writeStoredPanelWidth,
} from "./panel-width";

afterEach(() => window.localStorage.clear());

/** Exactly the room both sides need: the conversation, the grip and the panel at their floors. */
const TIGHT = MIN_MAIN_WIDTH + HANDLE_WIDTH + MIN_PANEL_WIDTH;

describe("whether the panel fits beside the conversation", () => {
  it("needs the conversation's floor, the grip and the panel's floor", () => {
    expect(panelFitsBeside(TIGHT)).toBe(true);
    expect(panelFitsBeside(TIGHT - 1)).toBe(false);
    expect(panelFitsBeside(390)).toBe(false);
  });

  it("takes a room that is not measured yet as fitting", () => {
    expect(panelFitsBeside(undefined)).toBe(true);
  });
});

describe("the width a panel can take", () => {
  it("leaves the conversation its floor", () => {
    expect(maxPanelWidth(1000)).toBe(1000 - MIN_MAIN_WIDTH - HANDLE_WIDTH);
    expect(clampPanelWidth(900, 1000)).toBe(596);
  });

  it("never goes under the panel's floor", () => {
    expect(clampPanelWidth(100, 1000)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(Number.NaN, 1000)).toBe(MIN_PANEL_WIDTH);
    expect(maxPanelWidth(TIGHT)).toBe(MIN_PANEL_WIDTH);
  });

  it("is only held by the floor in a room that is not measured", () => {
    expect(clampPanelWidth(5000, undefined)).toBe(5000);
    expect(clampPanelWidth(10, undefined)).toBe(MIN_PANEL_WIDTH);
  });

  it("keeps whole pixels", () => {
    expect(clampPanelWidth(400.6, 1000)).toBe(401);
  });
});

describe("the width a panel is drawn at", () => {
  it("is the width the person chose, else the panel's own default", () => {
    expect(resolvePanelWidth(undefined, "browser", 1400)).toBe(DEFAULT_PANEL_WIDTH.browser);
    expect(resolvePanelWidth(undefined, "inspector", 1400)).toBe(DEFAULT_PANEL_WIDTH.inspector);
    expect(resolvePanelWidth(555, "browser", 1400)).toBe(555);
  });

  it("is held to the room, and the chosen width is not rewritten by that", () => {
    expect(resolvePanelWidth(700, "browser", 900)).toBe(496);
    // widening the window brings the chosen width back: it is only the stored number that decides
    expect(resolvePanelWidth(700, "browser", 1400)).toBe(700);
  });

  it("puts the panel beside the conversation when both fit", () => {
    expect(panelLayout(undefined, "browser", 1400)).toEqual({ overlay: false, width: 440 });
    expect(panelLayout(undefined, "browser", undefined)).toEqual({ overlay: false, width: 440 });
  });

  it("lays the panel over the conversation when they do not both fit, never wider than the room", () => {
    expect(panelLayout(undefined, "browser", 700)).toEqual({ overlay: true, width: 440 });
    expect(panelLayout(600, "browser", 500)).toEqual({ overlay: true, width: 500 });
    expect(panelLayout(undefined, "inspector", 300)).toEqual({ overlay: true, width: 300 });
  });
});

describe("dragging the grip", () => {
  const base = { startWidth: 440, startX: 800, scale: 1, room: 1400 };

  it("widens the panel as the grip moves left and narrows it as it moves right", () => {
    expect(widthFromPointer({ ...base, pointerX: 700 })).toBe(540);
    expect(widthFromPointer({ ...base, pointerX: 900 })).toBe(340);
    expect(widthFromPointer({ ...base, pointerX: 800 })).toBe(440);
  });

  it("stops at both floors", () => {
    expect(widthFromPointer({ ...base, pointerX: -4000 })).toBe(1400 - MIN_MAIN_WIDTH - HANDLE_WIDTH);
    expect(widthFromPointer({ ...base, pointerX: 4000 })).toBe(MIN_PANEL_WIDTH);
  });

  it("counts the shell's zoom: screen pixels are not CSS pixels", () => {
    expect(widthFromPointer({ ...base, scale: 1.1, pointerX: 690 })).toBe(540);
  });

  it("ignores a scale that is not one", () => {
    expect(widthFromPointer({ ...base, scale: 0, pointerX: 700 })).toBe(540);
    expect(widthFromPointer({ ...base, scale: Number.NaN, pointerX: 700 })).toBe(540);
  });
});

describe("the keys on the grip", () => {
  it("moves the grip the way the arrow points", () => {
    expect(widthForKey("ArrowLeft", 440, 1400)).toBe(440 + KEY_STEP);
    expect(widthForKey("ArrowRight", 440, 1400)).toBe(440 - KEY_STEP);
  });

  it("goes all the way with Home and End", () => {
    expect(widthForKey("Home", 440, 1400)).toBe(996);
    expect(widthForKey("End", 440, 1400)).toBe(MIN_PANEL_WIDTH);
  });

  it("stops at the floors", () => {
    expect(widthForKey("ArrowLeft", 996, 1400)).toBe(996);
    expect(widthForKey("ArrowRight", MIN_PANEL_WIDTH, 1400)).toBe(MIN_PANEL_WIDTH);
  });

  it("leaves every other key alone", () => {
    expect(widthForKey("Enter", 440, 1400)).toBeUndefined();
    expect(widthForKey("a", 440, 1400)).toBeUndefined();
  });

  it("does not guess where Home is in a room that is not measured", () => {
    expect(widthForKey("Home", 440, undefined)).toBe(440);
  });
});

describe("the width kept across restarts", () => {
  it("is kept for each kind of panel on its own", () => {
    writeStoredPanelWidth("browser", 612);
    expect(readStoredPanelWidth("browser")).toBe(612);
    expect(readStoredPanelWidth("inspector")).toBeUndefined();
    writeStoredPanelWidth("inspector", 380);
    expect(readStoredPanelWidth("browser")).toBe(612);
    expect(readStoredPanelWidth("inspector")).toBe(380);
  });

  it("is forgotten by a reset", () => {
    writeStoredPanelWidth("browser", 612);
    clearStoredPanelWidth("browser");
    expect(readStoredPanelWidth("browser")).toBeUndefined();
  });

  it("reads nothing from what is not a width", () => {
    expect(parseStoredWidth(null)).toBeUndefined();
    expect(parseStoredWidth("")).toBeUndefined();
    expect(parseStoredWidth("wide")).toBeUndefined();
    expect(parseStoredWidth("Infinity")).toBeUndefined();
    expect(parseStoredWidth("120")).toBeUndefined();
    expect(parseStoredWidth("480.4")).toBe(480);
  });

  it("goes without when storage refuses", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied");
      },
    });
    try {
      expect(readStoredPanelWidth("browser")).toBeUndefined();
      expect(() => writeStoredPanelWidth("browser", 500)).not.toThrow();
      expect(() => clearStoredPanelWidth("browser")).not.toThrow();
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
  });
});
