import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAFT_ALL_PASTES_MAX_CHARS,
  DRAFT_KEPT_MS,
  DRAFT_KEY_PREFIX,
  DRAFT_PASTES_MAX_CHARS,
  DRAFT_SAVE_DELAY_MS,
  attachmentRefs,
  claimStoredDraft,
  contentIsEmpty,
  createDraftSaver,
  discardDraft,
  draftKey,
  forgetDraftClaims,
  holdUnrestoredAttachments,
  isExpired,
  parseStoredDraft,
  readStoredDraft,
  releaseUnrestoredAttachments,
  removeStoredDraft,
  sameContent,
  sweepStoredDrafts,
  withUnrestoredAttachments,
  writeStoredDraft,
} from "./composer-draft-store";
import type { DraftContent, DraftStorage } from "./composer-draft-store";

const NOW = Date.UTC(2026, 11, 11, 12);
const DAY = 24 * 60 * 60 * 1000;

class FakeStorage implements DraftStorage {
  readonly data = new Map<string, string>();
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

  it("keeps nothing, forgetting the earlier version, and does not throw, when the storage refuses even the words", () => {
    writeStoredDraft("s1", content({ text: "earlier" }), storage, NOW);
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

describe("how much of a draft is kept", () => {
  let storage: FakeStorage;
  beforeEach(() => {
    storage = new FakeStorage();
  });

  function seedOther(sessionId: string, { text = 0, pasted = 0 }: { text?: number; pasted?: number }): void {
    storage.setItem(
      draftKey(sessionId),
      JSON.stringify({
        version: 1,
        text: "x".repeat(text),
        pastes: pasted > 0 ? ["p".repeat(pasted)] : [],
        attachments: [],
        savedAt: NOW,
      }),
    );
  }

  it("keeps the pastes of a draft up to the limit and drops them past it, keeping the rest", () => {
    const attachments = [{ kind: "image" as const, name: "a.png" }];
    writeStoredDraft("fits", content({ pastes: ["p".repeat(DRAFT_PASTES_MAX_CHARS)], attachments }), storage, NOW);
    expect(readStoredDraft("fits", storage, NOW)?.pastes).toEqual(["p".repeat(DRAFT_PASTES_MAX_CHARS)]);
    writeStoredDraft("over", content({ pastes: ["p".repeat(DRAFT_PASTES_MAX_CHARS + 1)], attachments }), storage, NOW);
    expect(readStoredDraft("over", storage, NOW)).toMatchObject({ text: "half written", pastes: [], attachments });
  });

  it("counts all the pastes of one draft together, not each on its own", () => {
    const half = "p".repeat(DRAFT_PASTES_MAX_CHARS / 2);
    writeStoredDraft("s1", content({ pastes: [half, half] }), storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)?.pastes).toHaveLength(2);
    writeStoredDraft("s2", content({ pastes: [half, half, "p"] }), storage, NOW);
    expect(readStoredDraft("s2", storage, NOW)?.pastes).toEqual([]);
  });

  it("drops the pastes when the pastes of all the drafts together would pass the limit, and keeps the words", () => {
    seedOther("a", { pasted: DRAFT_ALL_PASTES_MAX_CHARS - 50_000 });
    writeStoredDraft("b", content({ pastes: ["p".repeat(100_000)] }), storage, NOW);
    expect(readStoredDraft("b", storage, NOW)).toMatchObject({ text: "half written", pastes: [] });
    storage.removeItem(draftKey("a"));
    seedOther("a", { pasted: 100_000 });
    writeStoredDraft("b", content({ pastes: ["p".repeat(100_000)] }), storage, NOW);
    expect(readStoredDraft("b", storage, NOW)?.pastes).toHaveLength(1);
  });

  it("does not count the words of other drafts against the pastes", () => {
    seedOther("a", { text: DRAFT_ALL_PASTES_MAX_CHARS });
    writeStoredDraft("b", content({ pastes: ["p".repeat(100_000)] }), storage, NOW);
    expect(readStoredDraft("b", storage, NOW)?.pastes).toHaveLength(1);
  });

  it("does not count its own earlier version, nor what is not a draft", () => {
    storage.setItem("peacock.remote.pairing", "t".repeat(2_000_000));
    writeStoredDraft("s1", content({ pastes: ["p".repeat(150_000)] }), storage, NOW);
    writeStoredDraft("s1", content({ pastes: ["p".repeat(150_001)] }), storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)?.pastes).toHaveLength(1);
  });

  it("keeps the words, in place of the earlier version, however much the other drafts hold", () => {
    writeStoredDraft("s1", content({ text: "earlier" }), storage, NOW);
    seedOther("a", { text: DRAFT_ALL_PASTES_MAX_CHARS, pasted: DRAFT_ALL_PASTES_MAX_CHARS });
    const attachments = [{ kind: "image" as const, name: "a.png" }];
    writeStoredDraft("s1", content({ text: "t".repeat(5_000), attachments }), storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)).toMatchObject({ text: "t".repeat(5_000), pastes: [], attachments });
    writeStoredDraft("s1", content({ text: "t".repeat(5_000), pastes: ["p".repeat(5_000)] }), storage, NOW);
    expect(readStoredDraft("s1", storage, NOW)).toMatchObject({ text: "t".repeat(5_000), pastes: [] });
    expect(readStoredDraft("a", storage, NOW)?.pastes).toHaveLength(1);
  });

  it("is not rewritten when only the pastes that never fit change", () => {
    const big = (ch: string) => content({ pastes: [ch.repeat(DRAFT_PASTES_MAX_CHARS + 1)] });
    writeStoredDraft("s1", big("a"), storage, NOW);
    const writes = storage.sets;
    writeStoredDraft("s1", big("b"), storage, NOW + DAY);
    expect(storage.sets).toBe(writes);
  });
});

describe("attachments a kept draft names that are not back", () => {
  const image = { kind: "image" as const, name: "shot.png" };
  const log = { kind: "file" as const, name: "dropped.log" };
  const mention = { kind: "file" as const, name: "a.ts", label: "src/a.ts" };

  beforeEach(() => forgetDraftClaims());

  it("adds them to the names of what is attached", () => {
    holdUnrestoredAttachments("s1", [image, log]);
    expect(withUnrestoredAttachments("s1", content({ attachments: [mention] })).attachments).toEqual([
      mention,
      image,
      log,
    ]);
  });

  it("leaves a session with none as it is", () => {
    const draft = content();
    expect(withUnrestoredAttachments("s1", draft)).toBe(draft);
  });

  it("stops naming one the draft now has, and does not bring it back", () => {
    holdUnrestoredAttachments("s1", [image, log]);
    expect(withUnrestoredAttachments("s1", content({ attachments: [log] })).attachments).toEqual([log, image]);
    expect(withUnrestoredAttachments("s1", content()).attachments).toEqual([image]);
  });

  it("lets one attachment answer for one name, so two of one name are not both met by one file", () => {
    holdUnrestoredAttachments("s1", [image, image]);
    expect(withUnrestoredAttachments("s1", content({ attachments: [image] })).attachments).toEqual([image, image]);
  });

  it("matches an @ file by its path, and anything else by kind and name", () => {
    holdUnrestoredAttachments("s1", [mention]);
    const other = { kind: "file" as const, name: "a.ts", label: "lib/a.ts" };
    expect(withUnrestoredAttachments("s1", content({ attachments: [other] })).attachments).toEqual([other, mention]);
    expect(withUnrestoredAttachments("s1", content({ attachments: [mention] })).attachments).toEqual([mention]);
    holdUnrestoredAttachments("s2", [log]);
    expect(
      withUnrestoredAttachments("s2", content({ attachments: [{ kind: "image", name: "dropped.log" }] })).attachments,
    ).toHaveLength(2);
  });

  it("stops naming them once released, and says whether there were any", () => {
    holdUnrestoredAttachments("s1", [image, log]);
    holdUnrestoredAttachments("s2", [log]);
    expect(releaseUnrestoredAttachments("s1")).toBe(true);
    expect(withUnrestoredAttachments("s1", content({ attachments: [mention] })).attachments).toEqual([mention]);
    expect(releaseUnrestoredAttachments("s1")).toBe(false);
    expect(withUnrestoredAttachments("s2", content()).attachments).toEqual([log]);
  });

  it("keeps each session's to itself, and forgets them when the draft is discarded", () => {
    holdUnrestoredAttachments("s1", [image]);
    expect(withUnrestoredAttachments("s2", content()).attachments).toEqual([]);
    discardDraft("s1");
    expect(withUnrestoredAttachments("s1", content()).attachments).toEqual([]);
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

  it("says a write is waiting only for the session it belongs to", () => {
    const draftSaver = saver();
    draftSaver.save("s1", content());
    expect(draftSaver.hasPending("s1")).toBe(true);
    expect(draftSaver.hasPending("s2")).toBe(false);
    expect(draftSaver.hasPending()).toBe(true);
  });

  it("tells listeners about a session once its draft has been stored or forgotten", () => {
    const draftSaver = saver();
    const seen: string[] = [];
    const leave = draftSaver.subscribe((sessionId) => {
      seen.push(`${sessionId}:${draftSaver.hasPending(sessionId)}:${readStoredDraft(sessionId, storage, NOW)?.text ?? ""}`);
    });
    draftSaver.save("s1", content({ text: "one" }));
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS);
    draftSaver.save("s1", content({ text: "" }));
    draftSaver.save("s2", content({ text: "two" }));
    draftSaver.discard("s2");
    expect(seen).toEqual(["s1:false:one", "s1:false:", "s2:false:"]);
    leave();
    draftSaver.discard("s1");
    expect(seen).toHaveLength(3);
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
