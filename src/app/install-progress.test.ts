import { describe, expect, it } from "vitest";
import { bytesPerSecond, timeLeftText, trackSpeed, type SpeedSample } from "./install-progress";

const MB = 1_000_000;

/** Readings of a download at `mbPerSecond`, one every `everyMs`, for `seconds`. */
function download(mbPerSecond: number, seconds: number, everyMs = 1000): SpeedSample[] {
  let samples: SpeedSample[] = [];
  for (let at = 0; at <= seconds * 1000; at += everyMs)
    samples = trackSpeed(samples, { at, bytes: (at / 1000) * mbPerSecond * MB });
  return samples;
}

describe("bytesPerSecond", () => {
  it("is unknown until the readings span long enough to be steady", () => {
    expect(bytesPerSecond([])).toBeUndefined();
    expect(bytesPerSecond([{ at: 0, bytes: 0 }])).toBeUndefined();
    expect(bytesPerSecond(download(10, 1))).toBeUndefined();
    expect(bytesPerSecond(download(10, 2))).toBeCloseTo(10 * MB);
  });

  it("is unknown while nothing is arriving", () => {
    expect(bytesPerSecond([{ at: 0, bytes: 5 * MB }, { at: 4000, bytes: 5 * MB }])).toBeUndefined();
  });
});

describe("trackSpeed", () => {
  it("forgets what is older than the window, so the speed follows the connection", () => {
    // 10 MB/s for 10 s, then 1 MB/s: after 20 s only the slow stretch is left
    let samples = download(10, 10);
    for (let second = 11; second <= 30; second += 1)
      samples = trackSpeed(samples, { at: second * 1000, bytes: 100 * MB + (second - 10) * MB });
    expect(bytesPerSecond(samples)).toBeCloseTo(1 * MB);
  });

  it("keeps one reading per gap when progress arrives with every chunk", () => {
    let samples: SpeedSample[] = [];
    for (let at = 0; at <= 5000; at += 10) samples = trackSpeed(samples, { at, bytes: at * 1000 });
    expect(samples.length).toBeLessThanOrEqual(13);
    expect(samples.at(-1)).toEqual({ at: 5000, bytes: 5_000_000 });
    expect(bytesPerSecond(samples)).toBeCloseTo(1_000_000);
  });

  it("starts again when the bytes go backwards, as a new download does", () => {
    const samples = trackSpeed(download(10, 5), { at: 6000, bytes: 1 * MB });
    expect(samples).toEqual([{ at: 6000, bytes: 1 * MB }]);
  });

  it("counts a stall longer than the window against the speed, not as an unknown", () => {
    // 50 MB by 5 s, then nothing until 30 s: 10 MB over the 25 s since the last reading before the window
    const samples = trackSpeed(download(10, 5), { at: 30_000, bytes: 60 * MB });
    expect(bytesPerSecond(samples)).toBeCloseTo((10 * MB) / 25);
  });

  it("keeps the speed known all through a long download with progress at every chunk, as the installer reports it", () => {
    // 50 ms apart for 40 s: the first reading ages out of the window at 10 s, then again and again
    let samples: SpeedSample[] = [];
    const unknownAt: number[] = [];
    for (let at = 0; at <= 40_000; at += 50) {
      samples = trackSpeed(samples, { at, bytes: (at / 1000) * 5 * MB });
      if (at >= 2000 && bytesPerSecond(samples) === undefined) unknownAt.push(at);
      if (at >= 2000) expect(bytesPerSecond(samples)).toBeCloseTo(5 * MB);
    }
    expect(unknownAt).toEqual([]);
    // and the list stays short however many chunks came
    expect(samples.length).toBeLessThanOrEqual(25);
  });
});

describe("timeLeftText", () => {
  it("says the time left when the size and the speed are both known", () => {
    expect(timeLeftText(20 * MB, 140 * MB, 1 * MB)).toBe("약 2분 남음");
    expect(timeLeftText(0, 140 * MB, 1 * MB)).toBe("약 2분 남음");
    expect(timeLeftText(81 * MB, 140 * MB, 1 * MB)).toBe("1분 미만 남음");
    expect(timeLeftText(90 * MB, 140 * MB, 0.6 * MB)).toBe("약 1분 남음");
    expect(timeLeftText(0, 140 * MB, 0.02 * MB)).toBe("약 2시간 남음");
  });

  it("says nothing when the size is not known", () => {
    expect(timeLeftText(20 * MB, undefined, 1 * MB)).toBeNull();
    expect(timeLeftText(20 * MB, 0, 1 * MB)).toBeNull();
  });

  it("says nothing when the speed is not known", () => {
    expect(timeLeftText(20 * MB, 140 * MB, undefined)).toBeNull();
    expect(timeLeftText(20 * MB, 140 * MB, 0)).toBeNull();
  });

  it("says nothing once every byte is in", () => {
    expect(timeLeftText(140 * MB, 140 * MB, 1 * MB)).toBeNull();
  });
});
