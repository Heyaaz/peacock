import { describe, expect, it } from "vitest";
import { nativeSessionShortcut } from "./shortcut";

const event = (key: string, extra: Record<string, unknown> = {}) => ({
  type: "keydown", key, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, ...extra,
});

describe("nativeSessionShortcut", () => {
  it("maps actual DOM keydown events for new and indexed sessions", () => {
    expect(nativeSessionShortcut(event("t"))).toEqual({ type: "new" });
    expect(nativeSessionShortcut(event("4"))).toEqual({ type: "select", index: 3 });
  });

  it("ignores repeats, handled input, and composition", () => {
    expect(nativeSessionShortcut(event("t", { repeat: true }))).toBeUndefined();
    expect(nativeSessionShortcut(event("t", { defaultPrevented: true }))).toBeUndefined();
    expect(nativeSessionShortcut(event("t", { isComposing: true }))).toBeUndefined();
  });
});
