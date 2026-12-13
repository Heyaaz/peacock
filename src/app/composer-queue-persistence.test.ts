/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import type { PendingRequest } from "../composer-utils";
import { composerQueue, composerSnapshots, saveComposerQueue } from "./composer-session";
import { composerQueueStorageKey } from "./composer-queue-store";

const sessionId = "queue-persistence-test";

function request(overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: "queued-1",
    text: "run the tests after this turn",
    mode: "followUp",
    label: "Queued",
    images: [],
    files: [],
    ...overrides,
  };
}

afterEach(() => {
  saveComposerQueue(sessionId, []);
  composerSnapshots.delete(sessionId);
  window.localStorage.clear();
});

describe("composer queue persistence", () => {
  it("brings the held queue back after the module snapshot is gone", () => {
    saveComposerQueue(sessionId, [request()]);
    composerSnapshots.delete(sessionId);
    expect(composerQueue(sessionId)).toEqual([request()]);
  });

  it("removes the stored queue when the last request leaves", () => {
    saveComposerQueue(sessionId, [request()]);
    expect(window.localStorage.getItem(composerQueueStorageKey(sessionId))).not.toBeNull();
    saveComposerQueue(sessionId, []);
    expect(window.localStorage.getItem(composerQueueStorageKey(sessionId))).toBeNull();
  });

  it("keeps a request that was in flight from being sent again automatically", () => {
    saveComposerQueue(sessionId, [request({ sending: true })]);
    composerSnapshots.delete(sessionId);
    expect(composerQueue(sessionId)).toEqual([request({ blocked: true })]);
  });
});
