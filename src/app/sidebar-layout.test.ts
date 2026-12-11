import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_KEY_STEP,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_OPEN_KEY,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  clearStoredSidebarWidth,
  parseStoredSidebarOpen,
  parseStoredSidebarWidth,
  readStoredSidebarOpen,
  readStoredSidebarWidth,
  sidebarCeiling,
  sidebarShellClasses,
  sidebarShellStyle,
  sidebarWidthForKey,
  sidebarWidthFromPointer,
  writeStoredSidebarOpen,
  writeStoredSidebarWidth,
} from "./sidebar-layout";

describe("whether the sidebar starts open", () => {
  it("closes it only for the exact stored value", () => {
    expect(parseStoredSidebarOpen("collapsed")).toBe(false);
    expect(parseStoredSidebarOpen("expanded")).toBe(true);
    // never written, or written by something else: open, which costs one key press if it was wrong
    expect(parseStoredSidebarOpen(null)).toBe(true);
    expect(parseStoredSidebarOpen(undefined)).toBe(true);
    expect(parseStoredSidebarOpen("")).toBe(true);
    expect(parseStoredSidebarOpen("Collapsed")).toBe(true);
    expect(parseStoredSidebarOpen("false")).toBe(true);
  });
});

describe("a stored width", () => {
  it("is used only when it is a number of pixels within bounds", () => {
    expect(parseStoredSidebarWidth("312")).toBe(312);
    expect(parseStoredSidebarWidth("312.4")).toBe(312);
    expect(parseStoredSidebarWidth(String(SIDEBAR_MIN_WIDTH))).toBe(SIDEBAR_MIN_WIDTH);
    expect(parseStoredSidebarWidth(String(SIDEBAR_MAX_WIDTH))).toBe(SIDEBAR_MAX_WIDTH);
    expect(parseStoredSidebarWidth(null)).toBeUndefined();
    expect(parseStoredSidebarWidth("")).toBeUndefined();
    expect(parseStoredSidebarWidth("  ")).toBeUndefined();
    expect(parseStoredSidebarWidth("wide")).toBeUndefined();
    expect(parseStoredSidebarWidth("Infinity")).toBeUndefined();
    expect(parseStoredSidebarWidth(String(SIDEBAR_MIN_WIDTH - 1))).toBeUndefined();
    expect(parseStoredSidebarWidth(String(SIDEBAR_MAX_WIDTH + 1))).toBeUndefined();
  });
});

describe("how wide the window lets the sidebar be", () => {
  it("is the maximum in a wide window and 40% of a narrower one", () => {
    expect(sidebarCeiling(2000)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarCeiling(1200)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarCeiling(1000)).toBe(400);
    expect(sidebarCeiling(1001)).toBe(400);
  });

  it("never goes under the floor, which wins in a window too narrow for both", () => {
    expect(sidebarCeiling(300)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarCeiling(0)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it("is the maximum while the shell is not measured", () => {
    expect(sidebarCeiling(undefined)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarCeiling(Number.NaN)).toBe(SIDEBAR_MAX_WIDTH);
  });
});

describe("clampSidebarWidth", () => {
  it("holds a width between 180 and 480", () => {
    expect(clampSidebarWidth(100)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(301.6)).toBe(302);
  });

  it("holds it to the window's share too", () => {
    expect(clampSidebarWidth(480, 1000)).toBe(400);
    expect(clampSidebarWidth(350, 1000)).toBe(350);
    expect(clampSidebarWidth(480, 400)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("falls back to the default for a width that is not a number", () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });
});

describe("dragging the edge", () => {
  const start = { startWidth: 292, startX: 300, scale: 1, shellWidth: 1600 as number | undefined };

  it("makes the sidebar as much wider as the edge moved right", () => {
    expect(sidebarWidthFromPointer({ ...start, pointerX: 340 })).toBe(332);
    expect(sidebarWidthFromPointer({ ...start, pointerX: 250 })).toBe(242);
  });

  it("divides the movement by the zoom the shell is drawn at", () => {
    // 1.1x: 44 screen pixels are 40 of the shell's own
    expect(sidebarWidthFromPointer({ ...start, scale: 1.1, pointerX: 344 })).toBe(332);
    // a zoom that is not a number is none at all
    expect(sidebarWidthFromPointer({ ...start, scale: 0, pointerX: 340 })).toBe(332);
    expect(sidebarWidthFromPointer({ ...start, scale: Number.NaN, pointerX: 340 })).toBe(332);
  });

  it("stops at the floor, the maximum and the window's share", () => {
    expect(sidebarWidthFromPointer({ ...start, pointerX: -500 })).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidthFromPointer({ ...start, pointerX: 9000 })).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarWidthFromPointer({ ...start, pointerX: 9000, shellWidth: 900 })).toBe(360);
  });
});

describe("keys on the edge", () => {
  it("moves it by one step, as the edge is seen", () => {
    expect(sidebarWidthForKey("ArrowRight", 292, 1600)).toBe(292 + SIDEBAR_KEY_STEP);
    expect(sidebarWidthForKey("ArrowLeft", 292, 1600)).toBe(292 - SIDEBAR_KEY_STEP);
  });

  it("goes all the way with Home and End", () => {
    expect(sidebarWidthForKey("Home", 292, 1600)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidthForKey("End", 292, 1600)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarWidthForKey("End", 292, 800)).toBe(320);
  });

  it("holds to the bounds and leaves other keys alone", () => {
    expect(sidebarWidthForKey("ArrowLeft", SIDEBAR_MIN_WIDTH, 1600)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidthForKey("ArrowRight", SIDEBAR_MAX_WIDTH, 1600)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarWidthForKey("Enter", 292, 1600)).toBeUndefined();
    expect(sidebarWidthForKey("a", 292, 1600)).toBeUndefined();
  });
});

describe("what the shell wears", () => {
  it("names the collapsed and the still states, and nothing when both are off", () => {
    expect(sidebarShellClasses({ open: true, still: false })).toBe("");
    expect(sidebarShellClasses({ open: false, still: false })).toBe(" is-sidebar-collapsed");
    expect(sidebarShellClasses({ open: true, still: true })).toBe(" is-sidebar-still");
    expect(sidebarShellClasses({ open: false, still: true })).toBe(" is-sidebar-collapsed is-sidebar-still");
  });

  it("sets the width only once the person has chosen one", () => {
    expect(sidebarShellStyle(undefined)).toBeUndefined();
    expect(sidebarShellStyle(320)).toEqual({ "--sidebar-width": "320px" });
  });
});

describe("what is kept", () => {
  const store = new Map<string, string>();

  function stubStorage(overrides: Partial<Storage> = {}): void {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
        ...overrides,
      },
    });
  }

  afterEach(() => {
    store.clear();
    vi.unstubAllGlobals();
  });

  it("keeps the open state as expanded or collapsed", () => {
    stubStorage();
    expect(readStoredSidebarOpen()).toBe(true);
    writeStoredSidebarOpen(false);
    expect(store.get(SIDEBAR_OPEN_KEY)).toBe("collapsed");
    expect(readStoredSidebarOpen()).toBe(false);
    writeStoredSidebarOpen(true);
    expect(store.get(SIDEBAR_OPEN_KEY)).toBe("expanded");
    expect(readStoredSidebarOpen()).toBe(true);
  });

  it("keeps the width, and forgets it on a reset", () => {
    stubStorage();
    expect(readStoredSidebarWidth()).toBeUndefined();
    writeStoredSidebarWidth(341.7);
    expect(store.get(SIDEBAR_WIDTH_KEY)).toBe("342");
    expect(readStoredSidebarWidth()).toBe(342);
    clearStoredSidebarWidth();
    expect(readStoredSidebarWidth()).toBeUndefined();
  });

  it("ignores a stored width that is out of bounds", () => {
    stubStorage();
    store.set(SIDEBAR_WIDTH_KEY, "9000");
    expect(readStoredSidebarWidth()).toBeUndefined();
  });

  it("carries on when storage refuses", () => {
    const refuse = (): never => {
      throw new Error("denied");
    };
    stubStorage({ getItem: refuse, setItem: refuse, removeItem: refuse });
    expect(readStoredSidebarOpen()).toBe(true);
    expect(readStoredSidebarWidth()).toBeUndefined();
    expect(() => writeStoredSidebarOpen(false)).not.toThrow();
    expect(() => writeStoredSidebarWidth(300)).not.toThrow();
    expect(() => clearStoredSidebarWidth()).not.toThrow();
  });

  it("carries on where there is no storage at all", () => {
    vi.stubGlobal("window", {});
    expect(readStoredSidebarOpen()).toBe(true);
    expect(readStoredSidebarWidth()).toBeUndefined();
  });
});
