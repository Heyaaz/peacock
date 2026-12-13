import { describe, expect, it } from "vitest";
import {
  conversationViewMode,
  readConversationViewModes,
  storeConversationViewModes,
  withConversationViewMode,
} from "./conversation-view-mode";

function memoryStorage(initial?: string) {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set("peacock:conversation-view-modes", initial);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe("conversation view modes", () => {
  it("uses a session's own mode and falls back to the global default", () => {
    const modes = { s1: "reader" } as const;
    expect(conversationViewMode(modes, "s1", "basic")).toBe("reader");
    expect(conversationViewMode(modes, "s2", "basic")).toBe("basic");
  });

  it("adds one session without mutating the others", () => {
    const modes = { s1: "reader" } as const;
    const next = withConversationViewMode(modes, "s2", "detailed");
    expect(next).toEqual({ s1: "reader", s2: "detailed" });
    expect(modes).toEqual({ s1: "reader" });
  });

  it("persists modes and ignores junk or unknown values", () => {
    const storage = memoryStorage(
      JSON.stringify({ s1: "reader", s2: "basic", broken: "nope" }),
    );
    expect(readConversationViewModes(storage)).toEqual({ s1: "reader", s2: "basic" });

    const next = withConversationViewMode(readConversationViewModes(storage), "s3", "detailed");
    storeConversationViewModes(next, storage);
    expect(readConversationViewModes(storage)).toEqual({
      s1: "reader",
      s2: "basic",
      s3: "detailed",
    });
  });

  it("treats unreadable storage as no overrides", () => {
    expect(readConversationViewModes(memoryStorage("not json"))).toEqual({});
    expect(
      readConversationViewModes({
        getItem: () => {
          throw new Error("storage disabled");
        },
      }),
    ).toEqual({});
  });
});
