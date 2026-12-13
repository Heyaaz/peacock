import { describe, expect, it } from "vitest";
import type { PendingRequest } from "./composer-utils";
import {
  COMPOSER_QUEUE_MAX_CHARS,
  composerQueueStorageKey,
  persistComposerQueue,
  restoreComposerQueue,
} from "./app/composer-queue-store";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

function request(overrides: Partial<PendingRequest> & Pick<PendingRequest, "id" | "text">): PendingRequest {
  const mode = overrides.mode ?? "followUp";
  return {
    mode,
    label: mode === "steer" ? "Steer" : "Queued",
    images: [],
    files: [],
    ...overrides,
    id: overrides.id,
    text: overrides.text,
  };
}

const image = {
  id: "image-1",
  name: "screenshot.png",
  mimeType: "image/png",
  data: "data:image/png;base64,AAAA",
};
const file = {
  id: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  size: 12,
  token: "lease-token",
};

describe("composer queue persistence", () => {
  it("restores the held text, order and modes", () => {
    const storage = memoryStorage();
    const pending = [
      request({ id: "first", text: "wait for the tests", mode: "followUp" }),
      request({ id: "second", text: "change course", mode: "steer" }),
    ];
    persistComposerQueue("session-a", pending, storage, 123);
    expect(restoreComposerQueue("session-a", storage)).toEqual(pending);
  });

  it("does not restore delivered receipts and blocks a request that was in flight", () => {
    const storage = memoryStorage();
    persistComposerQueue("session-b", [
      request({ id: "receipt", text: "already with the runtime", mode: "steer", delivered: true }),
      request({ id: "sending", text: "outcome unknown", sending: true }),
    ], storage, 123);
    expect(restoreComposerQueue("session-b", storage)).toEqual([
      request({ id: "sending", text: "outcome unknown", blocked: true }),
    ]);
  });

  it("keeps self-contained image data and names file leases that must be attached again", () => {
    const storage = memoryStorage();
    persistComposerQueue("session-c", [
      request({ id: "with-attachments", text: "look at these", images: [image], files: [file] }),
    ], storage, 123);
    expect(restoreComposerQueue("session-c", storage)).toEqual([
      request({
        id: "with-attachments",
        text: "look at these",
        images: [image],
        blocked: true,
        missingAttachments: ["notes.txt"],
      }),
    ]);
  });

  it("drops image data that would exceed the storage budget, keeping the text and names", () => {
    const storage = memoryStorage();
    persistComposerQueue("session-d", [
      request({
        id: "large-image",
        text: "keep the words",
        images: [{ ...image, data: "x".repeat(COMPOSER_QUEUE_MAX_CHARS) }],
      }),
    ], storage, 123);
    expect(restoreComposerQueue("session-d", storage)).toEqual([
      request({
        id: "large-image",
        text: "keep the words",
        blocked: true,
        missingAttachments: ["screenshot.png"],
      }),
    ]);
  });

  it("removes the stored queue when the last held request leaves", () => {
    const storage = memoryStorage();
    persistComposerQueue("session-e", [request({ id: "one", text: "queued" })], storage, 123);
    expect(storage.getItem(composerQueueStorageKey("session-e"))).not.toBeNull();
    persistComposerQueue("session-e", [], storage, 124);
    expect(storage.getItem(composerQueueStorageKey("session-e"))).toBeNull();
    expect(restoreComposerQueue("session-e", storage)).toBeUndefined();
  });

  it("discards a malformed stored queue instead of restoring it", () => {
    const storage = memoryStorage();
    storage.setItem(composerQueueStorageKey("session-f"), "{not json");
    expect(restoreComposerQueue("session-f", storage)).toBeUndefined();
    expect(storage.getItem(composerQueueStorageKey("session-f"))).toBeNull();
  });
});
