import { describe, expect, it } from "vitest";
import {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  clampZoom,
  keyZoom,
  stepZoom,
  toggleZoom,
  wheelZoom,
  zoomPercent,
  zoomedSize,
} from "./image-lightbox-zoom";

describe("clampZoom", () => {
  it("keeps the zoom between the fit and the maximum", () => {
    expect(clampZoom(0.4)).toBe(LIGHTBOX_MIN_ZOOM);
    expect(clampZoom(99)).toBe(LIGHTBOX_MAX_ZOOM);
    expect(clampZoom(2.345)).toBe(2.35);
  });

  it("falls back to the fit for a value that is not a number", () => {
    expect(clampZoom(Number.NaN)).toBe(LIGHTBOX_MIN_ZOOM);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(LIGHTBOX_MIN_ZOOM);
  });
});

describe("stepZoom", () => {
  it("zooms in by a quarter and back out to exactly the fit", () => {
    const zoomed = stepZoom(1, 1);
    expect(zoomed).toBe(1.25);
    expect(stepZoom(zoomed, -1)).toBe(1);
  });

  it("does not go below the fit or past the maximum", () => {
    expect(stepZoom(1, -1)).toBe(1);
    expect(stepZoom(LIGHTBOX_MAX_ZOOM, 1)).toBe(LIGHTBOX_MAX_ZOOM);
  });

  it("reaches the maximum in a bounded number of steps", () => {
    let zoom = 1;
    let steps = 0;
    while (zoom < LIGHTBOX_MAX_ZOOM && steps < 100) {
      zoom = stepZoom(zoom, 1);
      steps += 1;
    }
    expect(zoom).toBe(LIGHTBOX_MAX_ZOOM);
    expect(steps).toBeLessThan(20);
  });
});

describe("wheelZoom", () => {
  it("zooms in on a pinch out and out on a pinch in", () => {
    expect(wheelZoom(2, -10)).toBeGreaterThan(2);
    expect(wheelZoom(2, 10)).toBeLessThan(2);
    expect(wheelZoom(2, 0)).toBe(2);
  });

  it("caps one notch so it cannot cross the whole range", () => {
    expect(wheelZoom(1, -10_000)).toBe(wheelZoom(1, -50));
    expect(wheelZoom(1, -10_000)).toBeLessThan(LIGHTBOX_MAX_ZOOM);
  });
});

describe("keyZoom", () => {
  it("zooms in on + and =, out on - and _, and returns to the fit on 0", () => {
    expect(keyZoom("+", 1)).toBe(1.25);
    expect(keyZoom("=", 1)).toBe(1.25);
    expect(keyZoom("-", 2)).toBe(1.6);
    expect(keyZoom("_", 2)).toBe(1.6);
    expect(keyZoom("0", 4)).toBe(1);
  });

  it("is null for a key it does not use", () => {
    expect(keyZoom("a", 1)).toBeNull();
    expect(keyZoom("Enter", 1)).toBeNull();
  });
});

describe("toggleZoom", () => {
  it("zooms a fitted picture in and a zoomed one back to the fit", () => {
    expect(toggleZoom(1)).toBe(2);
    expect(toggleZoom(2)).toBe(1);
    expect(toggleZoom(1.25)).toBe(1);
  });
});

describe("zoomPercent", () => {
  it("names the zoom as a percentage of the fit", () => {
    expect(zoomPercent(1)).toBe("100%");
    expect(zoomPercent(1.25)).toBe("125%");
    expect(zoomPercent(1.56)).toBe("156%");
  });
});

describe("zoomedSize", () => {
  const stage = { width: 800, height: 600 };

  it("fits a large picture to the stage and scales from there", () => {
    expect(zoomedSize({ width: 1600, height: 900 }, stage, 1)).toEqual({ width: 800, height: 450 });
    expect(zoomedSize({ width: 1600, height: 900 }, stage, 2)).toEqual({ width: 1600, height: 900 });
  });

  it("fits a tall picture by its height", () => {
    expect(zoomedSize({ width: 600, height: 1200 }, stage, 1)).toEqual({ width: 300, height: 600 });
  });

  it("never upscales a small picture past its own pixels at the fit", () => {
    expect(zoomedSize({ width: 100, height: 50 }, stage, 1)).toEqual({ width: 100, height: 50 });
    expect(zoomedSize({ width: 100, height: 50 }, stage, 4)).toEqual({ width: 400, height: 200 });
  });

  it("has no size until both the picture and the stage are measured", () => {
    expect(zoomedSize({ width: 0, height: 0 }, stage, 2)).toBeNull();
    expect(zoomedSize({ width: 100, height: 50 }, { width: 0, height: 0 }, 2)).toBeNull();
  });
});
