import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAFT_KEPT_MS,
  DRAFT_KEY_PREFIX,
  DRAFT_SAVE_DELAY_MS,
  attachmentRefs,
  claimStoredDraft,
  contentIsEmpty,
  createDraftSaver,
  draftKey,
  forgetDraftClaims,
  isExpired,
  parseStoredDraft,
  readStoredDraft,
  removeStoredDraft,
  sameContent,
  sweepStoredDrafts,
  writeStoredDraft,
} from "./composer-draft-store";
import type { DraftContent, DraftStorage } from "./composer-draft-store";

const NOW = Date.UTC(2026, 11, 11, 12);
const DAY = 24 * 60 * 60 * 1000;

class FakeStorage implements DraftStorage {
  readonly data = new Map<string, string>();
  /** A write is refused when its value is longer than this: the quota. */
  quota = Number.POSITIVE_INFINITY;
  sets = 0;
  get length(): number {
    return this.data.size;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.sets += 1;
    if (value.length > this.quota) throw new DOMException("full", "QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const content = (overrides: Partial<DraftContent> = {}): DraftContent => ({
  text: "half written",
  pastes: [],
  attachments: [],
  ...overrides,
});

function stored(text = "half written", savedAt = NOW): string {
  return JSON.stringify({ version: 1, text, pastes: [], attachments: [], savedAt });
}

describe("draft contents", () => {
  it("files a session's draft under its own key", () => {
    expect(draftKey("a/b c")).toBe(`${DRAFT_KEY_PREFIX}a%2Fb%20c`);
  });

  it("remembers the names of attachments, and the path of an @ file", () => {
    expect(
      attachmentRefs(
        [{ name: "shot.png" }],
        [{ name: "main.ts", label: "src/main.ts" }, { name: "notes.txt" }],
      ),
    ).toEqual([
      { kind: "image", name: "shot.png" },
      { kind: "file", name: "main.ts", label: "src/main.ts" },
      { kind: "file", name: "notes.txt" },
    ]);
  });

  it("is empty with no words, paste or attachment, and whitespace is no words", () => {
    expect(contentIsEmpty(content({ text: " \n " }))).toBe(true);
    expect(contentIsEmpty(content({ text: "" }))).toBe(true);
    expect(contentIsEmpty(content({ text: "", pastes: ["log"] }))).toBe(false);
    expect(contentIsEmpty(content({ text: "", attachments: [{ kind: "image", name: "a.png" }] }))).toBe(false);
    expect(contentIsEmpty(content())).toBe(false);
  });

  it("compares contents by value", () => {
    expect(sameContent(content(), content())).toBe(true);
    expect(sameContent(content(), content({ text: "other" }))).toBe(false);
    expect(sameContent(content({ pastes: ["a"] }), content({ pastes: ["b"] }))).toBe(false);
    expect(
      sameContent(
        content({ attachments: [{ kind: "file", name: "a", label: "x/a" }] }),
        content({ attachments: [{ kind: "file", name: "a" }] }),
      ),
    ).toBe(false);
  });
});

describe("expiry", () => {
  it("keeps a draft for 30 days and forgets it after", () => {
    expect(DRAFT_KEPT_MS).toBe(30 * DAY);
    expect(isExpired(NOW - 30 * DAY, NOW)).toBe(false);
    expect(isExpired(NOW - 30 * DAY - 1, NOW)).toBe(true);
  });
});

describe("parseStoredDraft", () => {
  it("reads what was written", () => {
    expect(parseStoredDraft(stored(), NOW)).toEqual({
      version: 1,
      text: "half written",
      pastes: [],
      attachments: [],
      savedAt: NOW,
    });
  });

  it("refuses what this version did not write", () => {
    for (const raw of [
      null,
      "",
      "not json",
      "null",
      "[]",
      JSON.stringify({ version: 2, text: "x", pastes: [], attachments: [], savedAt: NOW }),
      JSON.stringify({ version: 1, text: 3, pastes: [], attachments: [], savedAt: NOW }),
      JSON.stringify({ version: 1, text: "x", pastes: [1], attachments: [], savedAt: NOW }),
      JSON.stringify({ version: 1, text: "x", pastes: [], attachments: [{ kind: "video", name: "a" }], savedAt: NOW }),
      JSON.stringify({ version: 1, text: "x", pastes: [], attachments: [], savedAt: "yesterday" }),
    ])
      expect(parseStoredDraft(raw, NOW)).toBeUndefined();
  });

  it("refuses a draft past 30 days and one with nothing in it", () => {
    expect(parseStoredDraft(stored("old", NOW - 31 * DAY), NOW)).toBeUndefined();
    expect(parseStoredDraft(stored("  ", NOW), NOW)).toBeUndefined();
  });
});

describe("the stored draft", () => {
  let storage: FakeStorage;
  beforeEach(() => {
    storage = new FakeStorage();
  });

  it("is written and read back with its pastes and attachment names", () => {
    const draft = content({
      pastes: ["line one\nline two"],
      attachments: [{ kind: "file", name: "main.ts", label: "src/main.ts" }],
    });
    writeStoredDraft("s1", draft, storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)).toEqual({ version: 1, ...draft, savedAt: NOW });
    expect(readStoredDraft("s2", storage, NOW)).toBeUndefined();
  });

  it("is forgotten when its contents are cleared", () => {
    writeStoredDraft("s1", content(), storage, NOW);
    writeStoredDraft("s1", content({ text: "" }), storage, NOW);
    expect(storage.data.size).toBe(0);
  });

  it("is forgotten on request", () => {
    writeStoredDraft("s1", content(), storage, NOW);
    removeStoredDraft("s1", storage);
    expect(storage.data.size).toBe(0);
  });

  it("is not rewritten when nothing changed, so an old draft does not look new", () => {
    writeStoredDraft("s1", content(), storage, NOW);
    writeStoredDraft("s1", content(), storage, NOW + 20 * DAY);
    expect(storage.sets).toBe(1);
    expect(readStoredDraft("s1", storage, NOW + 20 * DAY)?.savedAt).toBe(NOW);
    writeStoredDraft("s1", content({ text: "changed" }), storage, NOW + 20 * DAY);
    expect(readStoredDraft("s1", storage, NOW + 20 * DAY)?.savedAt).toBe(NOW + 20 * DAY);
  });

  it("is dropped on reading when it is too old or unreadable", () => {
    storage.setItem(draftKey("old"), stored("old", NOW - 31 * DAY));
    storage.setItem(draftKey("bad"), "{");
    expect(readStoredDraft("old", storage, NOW)).toBeUndefined();
    expect(readStoredDraft("bad", storage, NOW)).toBeUndefined();
    expect(storage.data.size).toBe(0);
  });

  it("keeps the words and the attachment names when the pastes do not fit", () => {
    storage.quota = 500;
    const draft = content({
      pastes: ["x".repeat(10_000)],
      attachments: [{ kind: "image", name: "a.png" }],
    });
    writeStoredDraft("s1", draft, storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)).toMatchObject({
      text: "half written",
      pastes: [],
      attachments: [{ kind: "image", name: "a.png" }],
    });
  });

  it("keeps nothing, and does not throw, when even the words do not fit", () => {
    storage.quota = 10;
    expect(() => writeStoredDraft("s1", content(), storage, NOW)).not.toThrow();
    expect(storage.data.size).toBe(0);
  });

  it("does nothing without storage", () => {
    expect(() => writeStoredDraft("s1", content(), null, NOW)).not.toThrow();
    expect(readStoredDraft("s1", null, NOW)).toBeUndefined();
  });

  it("is swept: old and unreadable drafts go, new ones and other keys stay", () => {
    storage.setItem(draftKey("old"), stored("old", NOW - 31 * DAY));
    storage.setItem(draftKey("bad"), "{");
    storage.setItem(draftKey("new"), stored("new"));
    storage.setItem("peacock.nudges.enabled", "1");
    expect(sweepStoredDrafts(storage, NOW)).toBe(2);
    expect([...storage.data.keys()].sort()).toEqual(["peacock.nudges.enabled", draftKey("new")].sort());
  });
});

describe("the draft saver", () => {
  let storage: FakeStorage;
  beforeEach(() => {
    vi.useFakeTimers();
    storage = new FakeStorage();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const saver = () => createDraftSaver({ storage: () => storage, now: () => NOW });

  it("writes once, after the last change of a burst", () => {
    const draftSaver = saver();
    draftSaver.save("s1", content({ text: "h" }));
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS - 1);
    draftSaver.save("s1", content({ text: "he" }));
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS - 1);
    expect(storage.sets).toBe(0);
    vi.advanceTimersByTime(1);
    expect(storage.sets).toBe(1);
    expect(readStoredDraft("s1", storage, NOW)?.text).toBe("he");
  });

  it("writes what is waiting for the session being left before taking the next one", () => {
    const draftSaver = saver();
    draftSaver.save("s1", content({ text: "first session" }));
    draftSaver.save("s2", content({ text: "second session" }));
    expect(readStoredDraft("s1", storage, NOW)?.text).toBe("first session");
    expect(readStoredDraft("s2", storage, NOW)).toBeUndefined();
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(readStoredDraft("s2", storage, NOW)?.text).toBe("second session");
  });

  it("writes at once when flushed, and has nothing left to write after", () => {
    const draftSaver = saver();
    draftSaver.save("s1", content());
    expect(draftSaver.hasPending()).toBe(true);
    draftSaver.flush();
    expect(readStoredDraft("s1", storage, NOW)).toBeDefined();
    expect(draftSaver.hasPending()).toBe(false);
    draftSaver.flush();
    expect(storage.sets).toBe(1);
  });

  it("forgets a sent draft at once, and nothing waiting can bring it back", () => {
    const draftSaver = saver();
    writeStoredDraft("s1", content(), storage, NOW);
    draftSaver.save("s1", content({ text: "sent words" }));
    draftSaver.discard("s1");
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS * 2);
    expect(storage.data.size).toBe(0);
  });

  it("keeps another session's waiting write when one session's draft is discarded", () => {
    const draftSaver = saver();
    draftSaver.save("s1", content({ text: "keep me" }));
    draftSaver.discard("s2");
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    expect(readStoredDraft("s1", storage, NOW)?.text).toBe("keep me");
  });

  it("does not throw without storage", () => {
    const draftSaver = createDraftSaver({ storage: () => null });
    draftSaver.save("s1", content());
    expect(() => draftSaver.flush()).not.toThrow();
  });
});

describe("claiming the draft of an earlier page", () => {
  beforeEach(() => forgetDraftClaims());

  it("hands it over the first time a session is shown and never again", () => {
    const storage = new FakeStorage();
    writeStoredDraft("s1", content(), storage, NOW);
    expect(claimStoredDraft("s1", storage, NOW)?.text).toBe("half written");
    expect(claimStoredDraft("s1", storage, NOW)).toBeUndefined();
  });

  it("sweeps old drafts the first time it is used", () => {
    const storage = new FakeStorage();
    storage.setItem(draftKey("old"), stored("old", NOW - 31 * DAY));
    claimStoredDraft("s1", storage, NOW);
    expect(storage.data.size).toBe(0);
  });

  it("has nothing for a session that kept no draft", () => {
    expect(claimStoredDraft("s9", new FakeStorage(), NOW)).toBeUndefined();
  });
});
