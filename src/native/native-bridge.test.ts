import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenMock, unlistenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
  unlistenMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import {
  abortNativeSession,
  listenNativeEvents,
  nativeErrorMessage,
  nativeOmpSessionRead,
  nativePrCreate,
  nativeStoreRead,
  nativeStoreWrite,
  respondNativeExtension,
  sendNativePrompt,
  startNativeSession,
  stopNativeSession,
} from "./native-bridge";
import type { NativeEvent } from "./native-state";

let listener: ((event: { payload: unknown }) => void) | null = null;

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
  unlistenMock.mockReset();
  listener = null;
  listenMock.mockImplementation((_name: string, handler: (event: { payload: unknown }) => void) => {
    listener = handler;
    return Promise.resolve(unlistenMock);
  });
});

describe("native bridge", () => {
  it("invokes Tauri commands with the flat camelCase argument contract", async () => {
    invokeMock.mockResolvedValueOnce({ id: "n1", cwd: "/tmp/work", model: "provider/model" });
    const session = await startNativeSession("/tmp/work");
    expect(invokeMock).toHaveBeenLastCalledWith("native_start", {
      cwd: "/tmp/work",
      resumeFile: null,
      sessionId: null,
      approvalMode: null,
      model: null,
    });
    expect(session).toEqual({ id: "n1", cwd: "/tmp/work", model: "provider/model" });

    invokeMock.mockResolvedValueOnce({ id: "n2", cwd: "/tmp", model: null });
    await startNativeSession(null);
    expect(invokeMock).toHaveBeenLastCalledWith("native_start", {
      cwd: null,
      resumeFile: null,
      sessionId: null,
      approvalMode: null,
      model: null,
    });

    invokeMock.mockResolvedValueOnce({ id: "n3", cwd: "/tmp", model: null });
    await startNativeSession("/tmp", "/tmp/session.jsonl", "n3", {
      permissionMode: "yolo",
      model: "provider/model",
    });
    expect(invokeMock).toHaveBeenLastCalledWith("native_start", {
      cwd: "/tmp",
      resumeFile: "/tmp/session.jsonl",
      sessionId: "n3",
      approvalMode: "yolo",
      model: "provider/model",
    });

    await sendNativePrompt("n1", "hello");
    expect(invokeMock).toHaveBeenLastCalledWith("native_send", {
      sessionId: "n1",
      message: "hello",
      streamingBehavior: null,
      images: null,
    });

    await sendNativePrompt("n1", "steer", "steer", [
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
    expect(invokeMock).toHaveBeenLastCalledWith("native_send", {
      sessionId: "n1",
      message: "steer",
      streamingBehavior: "steer",
      images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
    });

    await abortNativeSession("n1");
    expect(invokeMock).toHaveBeenLastCalledWith("native_abort", { sessionId: "n1" });

    await stopNativeSession("n1");
    expect(invokeMock).toHaveBeenLastCalledWith("native_stop", { sessionId: "n1" });
  });

  it("asks for the sandbox only when the session may only read", async () => {
    invokeMock.mockResolvedValue({ id: "n4", cwd: "/tmp", model: null });
    await startNativeSession("/tmp", null, null, undefined, undefined, undefined, "/tmp");
    expect(invokeMock.mock.calls.at(-1)?.[1]).toMatchObject({ readOnly: "/tmp" });
    await startNativeSession("/tmp");
    expect(invokeMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("readOnly");
  });

  it("rejects invalid native_start responses", async () => {
    invokeMock.mockResolvedValueOnce({ id: 123 });
    await expect(startNativeSession("/tmp")).rejects.toThrow("native_start returned an invalid session");
  });

  it("maps extension responses to value, confirmed, and cancelled fields", async () => {
    invokeMock.mockResolvedValue(undefined);
    await respondNativeExtension("n1", "req-1", { kind: "value", value: "Approve" });
    expect(invokeMock).toHaveBeenLastCalledWith("native_extension_response", {
      sessionId: "n1",
      id: "req-1",
      value: "Approve",
      confirmed: null,
      cancelled: false,
      payload: null,
    });

    await respondNativeExtension("n1", "req-2", { kind: "confirmed", confirmed: false });
    expect(invokeMock).toHaveBeenLastCalledWith("native_extension_response", {
      sessionId: "n1",
      id: "req-2",
      value: null,
      confirmed: false,
      cancelled: false,
      payload: null,
    });

    await respondNativeExtension("n1", "req-3", { kind: "cancelled" });
    expect(invokeMock).toHaveBeenLastCalledWith("native_extension_response", {
      sessionId: "n1",
      id: "req-3",
      value: null,
      confirmed: null,
      cancelled: true,
      payload: null,
    });

    await respondNativeExtension("n1", "req-4", { kind: "payload", payload: { answers: [] } });
    expect(invokeMock).toHaveBeenLastCalledWith("native_extension_response", {
      sessionId: "n1",
      id: "req-4",
      value: null,
      confirmed: null,
      cancelled: false,
      payload: { answers: [] },
    });
  });

  it("listens to native:event and drops malformed payloads", async () => {
    const events: NativeEvent[] = [];
    const stop = await listenNativeEvents((event) => events.push(event));
    expect(listenMock).toHaveBeenCalledWith("native:event", expect.any(Function));
    expect(listener).not.toBeNull();

    const payload = { kind: "frame", sessionId: "n1", frame: { type: "agent_start" } };
    listener?.({ payload });
    listener?.({ payload: { kind: "frame" } });
    listener?.({ payload: "bad" });

    expect(events).toEqual([{ kind: "frame", sessionId: "n1", frame: { type: "agent_start" } }]);
    stop();
    expect(unlistenMock).toHaveBeenCalledTimes(1);
  });

  it("formats unknown bridge errors", () => {
    expect(nativeErrorMessage(new Error("boom"), "fallback")).toBe("boom");
    expect(nativeErrorMessage("nope", "fallback")).toBe("nope");
    expect(nativeErrorMessage({ message: "ignored" }, "fallback")).toBe("fallback");
  });
});

describe("native storage", () => {
  it("distinguishes a missing store from an IO failure", async () => {
    invokeMock.mockResolvedValueOnce(null);
    await expect(nativeStoreRead("watch-state.json")).resolves.toBeNull();
    invokeMock.mockRejectedValueOnce(new Error("read denied"));
    await expect(nativeStoreRead("watch-state.json")).rejects.toThrow("read denied");
    invokeMock.mockRejectedValueOnce(new Error("disk full"));
    await expect(nativeStoreWrite("watch-state.json", "{}")).rejects.toThrow("disk full");
  });

  it("passes the confirmed pull request target and reads omp session files", async () => {
    invokeMock.mockResolvedValueOnce({ state: "ok" });
    const target = { repo: "o/r", base: "main", head: "feat", branch: "feat" };
    await nativePrCreate("/repo", "T", "body", target);
    expect(invokeMock).toHaveBeenLastCalledWith("native_pr_create", { workspace: "/repo", title: "T", body: "body", confirmed: target });
    invokeMock.mockResolvedValueOnce({ state: "ok" });
    await nativePrCreate("/repo", "T", "body");
    expect(invokeMock).toHaveBeenLastCalledWith("native_pr_create", { workspace: "/repo", title: "T", body: "body" });
    invokeMock.mockResolvedValueOnce("{}\n");
    await expect(nativeOmpSessionRead("/home/u/.omp/agent/sessions/w/a.jsonl")).resolves.toBe("{}\n");
    expect(invokeMock).toHaveBeenLastCalledWith("native_omp_session_read", { path: "/home/u/.omp/agent/sessions/w/a.jsonl" });
    invokeMock.mockResolvedValueOnce(null);
    await expect(nativeOmpSessionRead("/x.jsonl")).rejects.toThrow("omp session file read returned no text");
  });
});
