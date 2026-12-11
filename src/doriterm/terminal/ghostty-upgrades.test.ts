import { describe, expect, it, vi } from "vitest";
import type { GhosttyCore } from "@wterm/ghostty";
import { EnginePool, TERMINALS_PER_ENGINE } from "../ghostty-wasm/engine-pool";
import { KittyPngTranscoder, pngSize } from "./kitty-png";
import { FRAME_BYTES, HIDDEN_DRAIN_MS, OutputPacer } from "./output-pacer";
import { SynchronizedUpdate } from "./synchronized-update";
import { ctrlChordFromHangulKey, twoSetKey } from "./hangul-keys";
import { cwdFromOsc7, FileChecks, findTerminalLinkAt, fromFolder, resolveTerminalFilePath } from "./file-links";

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

describe("EnginePool", () => {
  it("shares up to TERMINALS_PER_ENGINE cores per WASM instance and releases when all dispose", async () => {
    let loads = 0;
    const pool = new EnginePool(
      async () => ({ id: ++loads }),
      TERMINALS_PER_ENGINE,
      (wasm) =>
        ({
          wasm,
          dispose: vi.fn(),
        }) as unknown as GhosttyCore,
    );

    const cores: GhosttyCore[] = [];
    for (let i = 0; i < TERMINALS_PER_ENGINE; i += 1) {
      cores.push(await pool.core());
    }
    expect(loads).toBe(1);
    expect(pool.engines).toBe(1);

    // 9th core allocates a second WASM instance
    const ninth = await pool.core();
    expect(loads).toBe(2);
    expect(pool.engines).toBe(2);

    // Disposing the 9th releases the second engine; double-dispose is idempotent
    ninth.dispose();
    ninth.dispose();
    expect(pool.engines).toBe(1);

    for (const core of cores) core.dispose();
    expect(pool.engines).toBe(0);
  });

  it("recovers cleanly when an engine load rejects", async () => {
    let attempt = 0;
    const pool = new EnginePool(
      async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("wasm fetch failed");
        return { ok: true };
      },
      2,
      () => ({ dispose: vi.fn() }) as unknown as GhosttyCore,
    );

    await expect(pool.core()).rejects.toThrow("wasm fetch failed");
    expect(pool.engines).toBe(0);

    const recovered = await pool.core();
    expect(pool.engines).toBe(1);
    recovered.dispose();
    expect(pool.engines).toBe(0);
  });
});

describe("KittyPngTranscoder", () => {
  it("transcodes multi-chunk Kitty PNG (f=100) into raw RGBA (f=32) and preserves stream order", async () => {
    const out: string[] = [];
    const transcoder = new KittyPngTranscoder(
      (bytes) => out.push(decode(bytes)),
      async () => ({ width: 2, height: 1, rgba: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255) }),
    );

    const payload = btoa("fake-png-bytes");
    const mid = Math.floor(payload.length / 2);
    transcoder.push("before ");
    transcoder.push(`\u001b_Ga=T,f=100,m=1;${payload.slice(0, mid)}\u001b\\`);
    transcoder.push(`\u001b_Gm=0;${payload.slice(mid)}\u001b\\`);
    transcoder.push(" after");

    // Text after the PNG waits until decode finishes
    expect(out).toEqual(["before "]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(out.length).toBe(3);
    expect(out[1]).toContain("\u001b_Ga=T,f=32,s=2,v=1;");
    expect(out[2]).toBe(" after");
  });

  it("passes non-PNG Kitty graphics (f=32) straight through", () => {
    const out: string[] = [];
    const transcoder = new KittyPngTranscoder((bytes) => out.push(decode(bytes)));
    const cmd = "\u001b_Ga=T,f=32,s=1,v=1;AAAA\u001b\\";
    transcoder.push(cmd);
    expect(out.join("")).toBe(cmd);
  });

  it("reads PNG header dimensions and rejects non-PNG buffers", () => {
    const header = new Uint8Array(24);
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(header.buffer);
    view.setUint32(16, 640);
    view.setUint32(20, 480);
    expect(pngSize(header)).toEqual({ width: 640, height: 480 });
    expect(pngSize(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe("OutputPacer & SynchronizedUpdate", () => {
  it("detects DEC 2026 synchronized updates across chunk boundaries", () => {
    const sync = new SynchronizedUpdate();
    sync.advance(encode("hello \u001b[?20"));
    expect(sync.open).toBe(false);
    sync.advance(encode("26hinside"));
    expect(sync.open).toBe(true);
    expect(sync.opened).toBe(true);
    const consumed = sync.advance(encode("body\u001b[?2026lafter"));
    expect(sync.open).toBe(false);
    expect(consumed).toBe("body\u001b[?2026l".length);
  });

  it("paces bursts to FRAME_BYTES per frame and holds paint across DEC 2026 updates", () => {
    const writes: Uint8Array[] = [];
    const frames: Array<() => void> = [];
    const holds: boolean[] = [];
    let now = 0;

    const pacer = new OutputPacer(
      (bytes) => writes.push(bytes),
      (run) => {
        frames.push(run);
        return () => {
          const i = frames.indexOf(run);
          if (i >= 0) frames.splice(i, 1);
        };
      },
      () => now,
      () => () => undefined,
    );
    pacer.holdSynchronized((held) => holds.push(held));

    // Normal burst > FRAME_BYTES is sliced across frames
    let credited = 0;
    const big = new Uint8Array(FRAME_BYTES * 2 + 100).fill(0x41);
    pacer.push(big, (n) => {
      credited += n;
    });
    expect(writes.length).toBe(0);
    expect(frames.length).toBe(1);

    frames.shift()?.();
    expect(writes.length).toBe(1);
    expect(writes[0]?.byteLength).toBe(FRAME_BYTES);
    expect(credited).toBe(FRAME_BYTES);

    frames.shift()?.();
    frames.shift()?.();
    expect(credited).toBe(big.byteLength);
    expect(frames.length).toBe(0); // zero rAF when idle

    // Synchronized update holds rendering until closed
    now += 100;
    pacer.push(encode("\u001b[?2026hframe-part-1"));
    frames.shift()?.();
    expect(holds).toEqual([true]);
    pacer.push(encode("frame-part-2\u001b[?2026l"));
    expect(holds).toEqual([true, false]);

    // Hidden pane buffers until revealed
    pacer.setVisible(false);
    pacer.push(encode("while-hidden"));
    expect(frames.length).toBe(0);
    const countBeforeReveal = writes.length;
    pacer.setVisible(true);
    expect(writes.length).toBe(countBeforeReveal + 1);
    expect(decode(writes.at(-1)!)).toBe("while-hidden");
  });
});

describe("OutputPacer in a pane that is not shown", () => {
  function pacerWithTimers() {
    const writes: Uint8Array[] = [];
    const frames: Array<() => void> = [];
    const timers: Array<{ run: () => void; ms: number }> = [];
    const pacer = new OutputPacer(
      (bytes) => writes.push(bytes),
      (run) => {
        frames.push(run);
        return () => {
          const at = frames.indexOf(run);
          if (at >= 0) frames.splice(at, 1);
        };
      },
      () => 0,
      (run, ms) => {
        const timer = { run, ms };
        timers.push(timer);
        return () => {
          const at = timers.indexOf(timer);
          if (at >= 0) timers.splice(at, 1);
        };
      },
    );
    return { pacer, writes, frames, timers };
  }

  it("drains on a timer, and credits what it wrote, so the shell behind it is not held at the gate", () => {
    const { pacer, writes, frames, timers } = pacerWithTimers();
    pacer.setVisible(false);
    let credited = 0;
    const credit = (bytes: number): void => {
      credited += bytes;
    };
    pacer.push(new Uint8Array(FRAME_BYTES * 3).fill(0x41), credit);
    pacer.push(encode("more"), credit);
    // no frames run for a pane nobody sees, and nothing is credited yet
    expect(frames).toHaveLength(0);
    expect(credited).toBe(0);
    expect(timers.map((timer) => timer.ms)).toEqual([HIDDEN_DRAIN_MS]);
    timers.shift()!.run();
    expect(credited).toBe(FRAME_BYTES * 3 + 4);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.byteLength).toBe(FRAME_BYTES * 3 + 4);
    // and it goes quiet again when the queue is empty
    expect(timers).toHaveLength(0);
    expect(frames).toHaveLength(0);
  });

  it("keeps draining as long as output keeps coming, and goes back to frames when shown", () => {
    const { pacer, writes, frames, timers } = pacerWithTimers();
    pacer.setVisible(false);
    pacer.push(encode("one"));
    timers.shift()!.run();
    pacer.push(encode("two"));
    expect(timers).toHaveLength(1);
    timers.shift()!.run();
    expect(writes.map(decode)).toEqual(["one", "two"]);
    pacer.setVisible(true);
    pacer.push(encode("three"));
    expect(timers).toHaveLength(0);
    expect(frames).toHaveLength(1);
    frames.shift()!();
    expect(writes.map(decode)).toEqual(["one", "two", "three"]);
  });

  it("writes what a pane missed in one piece when it is shown before the timer ran", () => {
    const { pacer, writes, timers } = pacerWithTimers();
    pacer.setVisible(false);
    pacer.push(encode("a"));
    pacer.push(encode("b"));
    pacer.setVisible(true);
    expect(writes.map(decode)).toEqual(["ab"]);
    expect(timers).toHaveLength(0);
  });
});

describe("Hangul 2-set Ctrl chords", () => {
  it("maps 2-set Korean keys to Latin physical keys and Ctrl chords", () => {
    expect(twoSetKey("ㅊ")).toBe("c");
    expect(twoSetKey("ㅇ")).toBe("d");
    expect(twoSetKey("ㅃ")).toBe("Q");
    expect(twoSetKey("a")).toBeUndefined();

    expect(ctrlChordFromHangulKey({ key: "ㅊ", ctrlKey: true, metaKey: false, altKey: false })).toBe("\x03");
    expect(ctrlChordFromHangulKey({ key: "ㅇ", ctrlKey: true, metaKey: false, altKey: false })).toBe("\x04");
    expect(
      ctrlChordFromHangulKey({ key: "Process", code: "KeyL", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe("\x0c");
    expect(ctrlChordFromHangulKey({ key: "c", ctrlKey: true, metaKey: false, altKey: false })).toBeNull();
    expect(ctrlChordFromHangulKey({ key: "ㅊ", ctrlKey: false, metaKey: false, altKey: false })).toBeNull();
  });
});

describe("Terminal file & URL links", () => {
  it("extracts URLs and file paths at column, resolves OSC 7 and relative folders, and caches checks", async () => {
    expect(fromFolder("../src/app.ts", "/repo/sub")).toBe("/repo/src/app.ts");
    expect(cwdFromOsc7("file://localhost/Users/dev/my%20app")).toBe("/Users/dev/my app");
    expect(resolveTerminalFilePath("./src/app.ts:42:5", "/Users/dev/repo")).toBe("/Users/dev/repo/src/app.ts");

    const line = "See https://example.com/docs, or ./src/app.tsx:12:3 for details.";
    const urlCol = line.indexOf("example.com");
    expect(findTerminalLinkAt(line, urlCol)).toMatchObject({ kind: "url", text: "https://example.com/docs" });

    const fileCol = line.indexOf("app.tsx");
    expect(findTerminalLinkAt(line, fileCol)).toMatchObject({
      kind: "file",
      text: "./src/app.tsx:12:3",
      relative: true,
    });

    const spy = vi.fn(async (p: string) => p.endsWith(".ts"));
    const checks = new FileChecks(spy);
    expect(await checks.ask("/a/b.ts")).toBe(true);
    expect(await checks.ask("/a/b.ts")).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
