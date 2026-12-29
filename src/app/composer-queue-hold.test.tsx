/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageInput } from "../backend/types";
import type { PendingRequest } from "../composer-utils";
import {
  Composer,
  composerQueue,
  releaseQueuedSession,
  saveComposerQueue,
  submitComposerInput,
  subscribeComposerReleaseRetry,
  type ComposerProps,
} from "./composer";
import { cancelHoldingQueue, composerSnapshots, requestQueueReleaseRetry } from "./composer-session";
import { composerQueueStorageKey, persistComposerQueue, restoreComposerQueue } from "./composer-queue-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HELD_NOTICE = "중지해서 보류했습니다. 보내거나 버릴 때까지 그대로 둡니다.";

function entry(id: string, text: string, overrides: Partial<PendingRequest> = {}): PendingRequest {
  return { id, text, mode: "followUp", label: "Queued", images: [], files: [], ...overrides };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  window.localStorage.clear();
});

async function mount(overrides: Partial<ComposerProps> = {}, queue: PendingRequest[] = []) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, queue);
  const send = vi.fn(async (_input: MessageInput) => undefined);
  const cancel = vi.fn(async () => undefined);
  const flush = vi.fn(async () => undefined);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  let props: ComposerProps = {
    sessionId, running: true, sessionTitle: "Test", workspace: "/repo", workspaces: ["/repo", "/other"],
    commands: [{ name: "review", description: "Review" }, { name: "abort", description: "Stop" }],
    configOptions: [{
      id: "model", name: "Model", type: "select", category: "model", currentValue: "a",
      options: [{ value: "a", name: "A" }, { value: "b", name: "B" }],
    }],
    runningSubmission: "queue", onSend: send, onCancel: cancel, onFlushQueued: flush,
    onWorkspaceChange: () => {}, onConfigChange: () => {}, ...overrides,
  };
  const render = async (next: Partial<ComposerProps> = {}) => {
    props = { ...props, ...next };
    await act(async () => root.render(createElement(Composer, props)));
  };
  await render();
  let closed = false;
  const unmount = async () => {
    if (closed) return;
    closed = true;
    await act(async () => root.unmount());
    node.remove();
  };
  cleanups.push(async () => {
    await unmount();
    saveComposerQueue(sessionId, []);
  });
  const textarea = node.querySelector("textarea")!;
  return { node, textarea, send, cancel, flush, sessionId, render, unmount };
}

async function type(input: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function click(element: Element | null) {
  await act(async () => (element as HTMLButtonElement).click());
}

function texts(sessionId: string) {
  return composerQueue(sessionId).map((item) => item.text);
}

describe("Escape closes one layer at a time", () => {
  it("closes the command list before it stops the run", async () => {
    const test = await mount({}, [entry("a", "waiting")]);
    await type(test.textarea, "/rev");
    expect(test.node.querySelector(".command-palette")).not.toBeNull();
    const first = await press(test.textarea, "Escape");
    expect(first.defaultPrevented).toBe(true);
    expect(test.node.querySelector(".command-palette")).toBeNull();
    expect(test.cancel).not.toHaveBeenCalled();
    expect(composerQueue(test.sessionId)).toEqual([entry("a", "waiting")]);
    await press(test.textarea, "Escape");
    expect(test.cancel).toHaveBeenCalledTimes(1);
  });

  it("closes a command list that is still loading", async () => {
    const test = await mount({ commands: [], commandsLoad: "loading" });
    await type(test.textarea, "/rev");
    expect(test.node.querySelector(".command-palette")).not.toBeNull();
    await press(test.textarea, "Escape");
    expect(test.node.querySelector(".command-palette")).toBeNull();
    expect(test.cancel).not.toHaveBeenCalled();
    await press(test.textarea, "Escape");
    expect(test.cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "workspace", open: ".composer-context", menu: ".workspace-menu" },
    { name: "model", open: ".composer-model > button", menu: ".model-catalog-picker" },
  ])("closes the $name menu without stopping the run, wherever the focus is", async ({ open, menu }) => {
    const test = await mount();
    for (const target of [test.textarea, document.body]) {
      await click(test.node.querySelector(open));
      expect(test.node.querySelector(menu)).not.toBeNull();
      const event = await press(target, "Escape");
      expect(event.defaultPrevented).toBe(true);
      expect(test.node.querySelector(menu)).toBeNull();
      expect(test.cancel).not.toHaveBeenCalled();
    }
    await press(test.textarea, "Escape");
    expect(test.cancel).toHaveBeenCalledTimes(1);
  });

  it("closes the command list from the page without letting the Escape reach the shell", async () => {
    const test = await mount();
    await type(test.textarea, "/rev");
    const event = await press(document.body, "Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(test.node.querySelector(".command-palette")).toBeNull();
    expect((await press(document.body, "Escape")).defaultPrevented).toBe(false);
  });

  it("does not stop the run on a repeated Escape", async () => {
    const test = await mount();
    await press(test.textarea, "Escape", { repeat: true });
    expect(test.cancel).not.toHaveBeenCalled();
  });

  it("leaves the run alone while the IME is composing", async () => {
    const test = await mount({}, [entry("a", "waiting")]);
    await act(async () => { test.textarea.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
    await press(test.textarea, "Escape");
    await press(test.textarea, "Escape", { isComposing: true });
    expect(test.cancel).not.toHaveBeenCalled();
    expect(composerQueue(test.sessionId)).toEqual([entry("a", "waiting")]);
  });

  it("keeps the queue on Escape when nothing is running", async () => {
    const queue = [entry("a", "waiting", { blocked: true }), entry("b", "later")];
    const test = await mount({ running: false }, queue);
    await press(test.textarea, "Escape");
    expect(test.cancel).not.toHaveBeenCalled();
    expect(composerQueue(test.sessionId)).toEqual(queue);
  });
});

describe("stopping holds the queue", () => {
  it.each([
    { name: "Escape", stop: async (test: Awaited<ReturnType<typeof mount>>) => { await press(test.textarea, "Escape"); } },
    { name: "the stop button", stop: async (test: Awaited<ReturnType<typeof mount>>) => { await click(test.node.querySelector(".send-button--stop")); } },
    { name: "/abort", stop: async (test: Awaited<ReturnType<typeof mount>>) => {
      await type(test.textarea, "/abort");
      await press(test.textarea, "Enter");
    } },
  ])("sends nothing when $name ends the turn before the cancel resolves", async ({ stop }) => {
    let finish!: () => void;
    const cancel = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const test = await mount({ onCancel: cancel }, [entry("a", "first"), entry("b", "second")]);
    await stop(test);
    expect(cancel).toHaveBeenCalledTimes(1);
    await test.render({ running: false });
    expect(test.send).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(test.send).not.toHaveBeenCalled();
    expect(composerQueue(test.sessionId)).toEqual([
      entry("a", "first", { held: true }),
      entry("b", "second", { held: true }),
    ]);
    expect([...test.node.querySelectorAll(".composer-queue-item em")].map((mark) => mark.textContent))
      .toEqual(["보류", "보류"]);
    expect(test.node.querySelector(".composer-queue small")?.textContent).toBe(HELD_NOTICE);
  });

  it("leaves delivered and in-flight entries as they are", async () => {
    const delivered = entry("d", "delivered", { mode: "steer", delivered: true });
    const sending = entry("s", "sending", { sending: true });
    const test = await mount({}, [delivered, sending, entry("a", "waiting")]);
    await press(test.textarea, "Escape");
    expect(composerQueue(test.sessionId)).toEqual([delivered, sending, entry("a", "waiting", { held: true })]);
  });

  it("releases only what this stop held when the cancel fails", async () => {
    const cancel = vi.fn(async () => { throw new Error("cancel refused"); });
    const test = await mount({ onCancel: cancel }, [entry("a", "held before", { held: true }), entry("b", "waiting")]);
    await press(test.textarea, "Escape");
    expect(composerQueue(test.sessionId)).toEqual([
      entry("a", "held before", { held: true }),
      entry("b", "waiting"),
    ]);
  });

  it("offers the restored queue for release when the turn ended before the cancel failed", async () => {
    const sessionId = crypto.randomUUID();
    saveComposerQueue(sessionId, [entry("a", "waiting")]);
    const retried: string[] = [];
    const unsubscribe = subscribeComposerReleaseRetry((id) => retried.push(id));
    await expect(cancelHoldingQueue(sessionId, async () => { throw new Error("nothing to cancel"); })).rejects.toThrow();
    unsubscribe();
    expect(retried).toEqual([sessionId]);
    saveComposerQueue(sessionId, []);
  });

  it.each(["first", "second"] as const)("keeps the hold when the %s of two overlapping stops succeeds", async (winner) => {
    const sessionId = crypto.randomUUID();
    saveComposerQueue(sessionId, [entry("a", "waiting")]);
    const attempts: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const cancel = () => new Promise<void>((resolve, reject) => { attempts.push({ resolve, reject }); });
    const first = cancelHoldingQueue(sessionId, cancel).catch(() => "failed");
    const second = cancelHoldingQueue(sessionId, cancel).catch(() => "failed");
    const [won, lost] = winner === "first" ? attempts : [attempts[1], attempts[0]];
    won!.resolve();
    lost!.reject(new Error("already stopped"));
    await Promise.all([first, second]);
    expect(composerQueue(sessionId)).toEqual([entry("a", "waiting", { held: true })]);
    saveComposerQueue(sessionId, []);
  });

  it("reports a failed cancel to the caller after putting the queue back", async () => {
    const sessionId = crypto.randomUUID();
    saveComposerQueue(sessionId, [entry("a", "waiting")]);
    const failure = new Error("cancel refused");
    await expect(cancelHoldingQueue(sessionId, async () => {
      expect(composerQueue(sessionId)).toEqual([entry("a", "waiting", { held: true })]);
      throw failure;
    })).rejects.toBe(failure);
    expect(composerQueue(sessionId)).toEqual([entry("a", "waiting")]);
    saveComposerQueue(sessionId, []);
  });
});

describe("held entries are sent only by hand", () => {
  it("sends a new message right away and keeps the held one", async () => {
    const held = entry("a", "set aside", { held: true });
    const test = await mount({ running: false, runningSubmission: "steer" }, [held]);
    await type(test.textarea, "new request");
    await press(test.textarea, "Enter");
    expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "new request", images: [], files: [] });
    expect(composerQueue(test.sessionId)).toEqual([held]);
    await test.render({ running: true });
    await test.render({ running: false });
    expect(test.send).toHaveBeenCalledTimes(1);
    expect(composerQueue(test.sessionId)).toEqual([held]);
  });

  it("does the same for a submission without a mounted composer", () => {
    const sessionId = crypto.randomUUID();
    const held = entry("a", "set aside", { held: true });
    saveComposerQueue(sessionId, [held]);
    const send = vi.fn(async () => undefined);
    submitComposerInput(sessionId, { text: "new request", images: [], files: [] }, { running: false, runningSubmission: "queue", send });
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: "new request", images: [], files: [] });
    expect(composerQueue(sessionId)).toEqual([held]);
    saveComposerQueue(sessionId, []);
  });

  it("releases what was queued after the held entries when the turn ends", async () => {
    const held = entry("a", "set aside", { held: true });
    const test = await mount({}, [held, entry("b", "queued later")]);
    await test.render({ running: false });
    expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "queued later", images: [], files: [] });
    expect(composerQueue(test.sessionId)).toEqual([held]);
  });

  it("skips held entries in a background release", async () => {
    const sessionId = crypto.randomUUID();
    const held = entry("a", "set aside", { held: true });
    const stale = entry("c", "needs a file", { held: true, blocked: true, missingAttachments: ["notes.txt"] });
    saveComposerQueue(sessionId, [held, stale, entry("b", "queued later")]);
    const sent: string[] = [];
    await releaseQueuedSession(sessionId, async (request) => { sent.push(request.text); });
    expect(sent).toEqual(["queued later"]);
    expect(composerQueue(sessionId)).toEqual([held, stale]);
    saveComposerQueue(sessionId, []);
  });

  it("asks for no release retry when only held entries are left", () => {
    const retried: string[] = [];
    const unsubscribe = subscribeComposerReleaseRetry((sessionId) => retried.push(sessionId));
    requestQueueReleaseRetry("only-held", [entry("a", "set aside", { held: true })]);
    requestQueueReleaseRetry("held-then-new", [entry("a", "set aside", { held: true }), entry("b", "new")]);
    unsubscribe();
    expect(retried).toEqual(["held-then-new"]);
  });

  it("resumes the held entries in order on an empty Enter", async () => {
    const test = await mount({ running: false }, [
      entry("a", "first", { held: true }),
      entry("b", "second", { held: true }),
    ]);
    expect(test.node.querySelector(".composer-queue-item .composer-queue-enter")).not.toBeNull();
    await press(test.textarea, "Enter");
    expect(test.send.mock.calls.map(([request]) => request.text)).toEqual(["first", "second"]);
    expect(composerQueue(test.sessionId)).toEqual([]);
  });

  it("marks a failed resume as blocked like any other send", async () => {
    const send = vi.fn(async () => { throw new Error("unknown delivery"); });
    const test = await mount({ running: false, onSend: send }, [entry("a", "first", { held: true })]);
    await press(test.textarea, "Enter");
    expect(composerQueue(test.sessionId)).toEqual([entry("a", "first", { blocked: true })]);
  });

  it("keeps entries held while another one still needs review", async () => {
    const queue = [entry("a", "uncertain", { blocked: true }), entry("b", "set aside", { held: true })];
    const test = await mount({ running: false }, queue);
    await press(test.textarea, "Enter");
    expect(test.send).not.toHaveBeenCalled();
    expect(composerQueue(test.sessionId)).toEqual(queue);
    expect(test.node.querySelector(".composer-queue small")?.textContent)
      .toContain("이미 처리됐을 수 있습니다");
  });

  it.each([false, true])("sends one held entry with Send now (failure: %s)", async (fails) => {
    const send = vi.fn(async () => { if (fails) throw new Error("unknown delivery"); return undefined; });
    const test = await mount({ running: false, onSend: send }, [
      entry("a", "first", { held: true }),
      entry("b", "second", { held: true }),
    ]);
    await click(test.node.querySelector(".composer-queue-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: "first", images: [], files: [] });
    expect(composerQueue(test.sessionId)).toEqual(fails
      ? [entry("a", "first", { blocked: true }), entry("b", "second", { held: true })]
      : [entry("b", "second", { held: true })]);
  });

  it("pulls a held entry back into the input and discards another", async () => {
    const test = await mount({ running: false }, [
      entry("a", "first", { held: true }),
      entry("b", "second", { held: true }),
    ]);
    await click(test.node.querySelector(".composer-queue-edit"));
    expect(test.textarea.value).toBe("first");
    await click(test.node.querySelector(".composer-queue-discard"));
    expect(composerQueue(test.sessionId)).toEqual([]);
  });

  it("names the missing file ahead of the held notice", async () => {
    const test = await mount({ running: false }, [
      entry("a", "first", { held: true, blocked: true, missingAttachments: ["notes.txt"] }),
    ]);
    expect(test.node.querySelector(".composer-queue-item em")?.textContent).toBe("첨부 필요");
    expect(test.node.querySelector(".composer-queue small")?.textContent).toContain("notes.txt");
  });
});

describe("held entries survive restarts", () => {
  it("stores the held mark and reads older queues without it", () => {
    persistComposerQueue("held-session", [entry("a", "set aside", { held: true }), entry("b", "waiting")]);
    expect(restoreComposerQueue("held-session")).toEqual([
      entry("a", "set aside", { held: true }),
      entry("b", "waiting"),
    ]);
    window.localStorage.setItem(composerQueueStorageKey("old-session"), JSON.stringify({
      version: 1,
      savedAt: 1,
      entries: [{ id: "a", text: "old", mode: "followUp", label: "Queued" }],
    }));
    expect(restoreComposerQueue("old-session")).toEqual([entry("a", "old")]);
  });

  it("still holds after the session is restored from storage", async () => {
    const test = await mount({}, [entry("a", "set aside")]);
    await press(test.textarea, "Escape");
    await test.unmount();
    composerSnapshots.delete(test.sessionId);
    const sent: string[] = [];
    await releaseQueuedSession(test.sessionId, async (request) => { sent.push(request.text); });
    expect(sent).toEqual([]);
    expect(composerQueue(test.sessionId)).toEqual([entry("a", "set aside", { held: true })]);
    expect(texts(test.sessionId)).toEqual(["set aside"]);
  });
});
