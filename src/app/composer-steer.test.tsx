/** @vitest-environment happy-dom */
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  Composer,
  type ComposerHandle,
  composerQueue,
  prefillComposerDraft,
  publishComposerDraftRecovery,
  saveComposerQueue,
  type ComposerProps,
} from "./composer";
import { submitComposerInput, acknowledgeDeliveredSteer, composerSnapshots, withoutIdleSteerPrefix } from "./composer-session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, [
    { id: "first", text: "change direction", mode: "followUp", label: "Queued", images: [], files: [] },
    { id: "second", text: "keep waiting", mode: "followUp", label: "Queued", images: [], files: [] },
  ]);
  const send = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  const flush = vi.fn(async () => undefined);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  await act(async () => root.render(createElement(Composer, {
    sessionId, running: true, sessionTitle: "Test", workspace: "/repo", workspaces: ["/repo"],
    commands: [], configOptions: [], runningSubmission: "queue", onSend: send,
    onCancel: cancel, onFlushQueued: flush, onCompact: () => {}, onNewSession: () => {},
    onWorkspaceChange: () => {}, onConfigChange: () => {}, onCycleThinking: () => {}, ...overrides,
  })));
  return { node, send, cancel, flush, sessionId, close: async () => {
    await act(async () => root.unmount()); node.remove(); saveComposerQueue(sessionId, []);
  } };
}

async function type(input: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(input: HTMLTextAreaElement, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  await act(async () => { input.dispatchEvent(event); });
  return event;
}

async function releaseEnter(input: HTMLTextAreaElement) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
  });
}

async function nextFrame() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
}

describe("running composer Enter", () => {
  it.each(["queue", "steer"] as const)("applies the %s preference to an actual keydown", async (preference) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount({ runningSubmission: preference });
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      input.focus();
      await type(input, "change course");
      expect((await pressEnter(input)).defaultPrevented).toBe(true);
      expect(input.value).toBe("");
      expect(test.cancel).not.toHaveBeenCalled();
      expect(test.flush).not.toHaveBeenCalled();
      if (preference === "queue") {
        expect(test.send).not.toHaveBeenCalled();
        expect(composerQueue(test.sessionId)).toEqual([
          expect.objectContaining({ text: "change course", mode: "followUp" }),
        ]);
      } else {
        expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/steer change course", images: [], files: [] });
        expect(composerQueue(test.sessionId)).toEqual([
          expect.objectContaining({ text: "change course", mode: "steer", delivered: true }),
        ]);
        expect(test.node.querySelector(".composer-queue-item--delivered")).not.toBeNull();
        await act(async () => acknowledgeDeliveredSteer(test.sessionId, "change course"));
        expect(composerQueue(test.sessionId)).toEqual([]);
      }
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("marks the waiting steer with Enter and delivers it now on an empty Enter", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount({ runningSubmission: "steer" });
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      input.focus();
      await type(input, "change course");
      await pressEnter(input);
      await releaseEnter(input);
      const chip = test.node.querySelector(".composer-queue-item--delivered")!;
      expect(chip.querySelector(".composer-queue-enter")?.textContent).toBe("↵ Enter");

      await type(input, "draft");
      expect(test.node.querySelector(".composer-queue-enter")).toBeNull();
      await type(input, "");

      clock.mockReturnValue(10_500);
      expect((await pressEnter(input)).defaultPrevented).toBe(true);
      expect(test.flush).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledTimes(1);
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "change course", delivered: true }),
      ]);
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("gives the waiting steer a tap control for a phone, which has no Enter to press", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount({ runningSubmission: "steer" });
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      input.focus();
      await type(input, "change course");
      await pressEnter(input);
      await releaseEnter(input);
      const button = test.node.querySelector<HTMLButtonElement>(".composer-queue-item--delivered .composer-queue-deliver")!;
      expect(button.textContent).toBe("지금 반영");
      await type(input, "draft");
      await act(async () => { button.click(); });
      expect(test.flush).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("draft");
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "change course", delivered: true }),
      ]);
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("keeps a plain Enter behind an existing queue under the steer preference", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount({ runningSubmission: "steer" });
    try {
      const input = test.node.querySelector("textarea")!;
      await type(input, "after those");
      await pressEnter(input);
      expect(composerQueue(test.sessionId).map((entry) => entry.text)).toEqual([
        "change direction", "keep waiting", "after those",
      ]);
      expect(test.send).not.toHaveBeenCalled();
      expect(test.flush).not.toHaveBeenCalled();
      expect(test.cancel).not.toHaveBeenCalled();
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("releases the queued draft on a blank second Enter through flush, not cancel", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount();
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      input.focus();
      await type(input, "change course");
      await pressEnter(input);
      await nextFrame();
      expect(document.activeElement).toBe(input);
      expect(composerQueue(test.sessionId)).toHaveLength(1);
      expect((await pressEnter(input)).defaultPrevented).toBe(true);
      expect(test.flush).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "change course", images: [], files: [] });
      expect(test.flush.mock.invocationCallOrder[0]).toBeLessThan(test.send.mock.invocationCallOrder[0]!);
      expect(test.cancel).not.toHaveBeenCalled();
      expect(composerQueue(test.sessionId)).toEqual([]);
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("restores textarea focus after submitting with the send button", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount();
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      await type(input, "change course");
      const button = test.node.querySelector<HTMLButtonElement>("button[type=submit]")!;
      button.focus();
      await act(async () => button.click());
      await nextFrame();
      expect(document.activeElement).toBe(input);
      expect(composerQueue(test.sessionId)).toHaveLength(1);
      await pressEnter(input);
      expect(test.flush).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "change course", images: [], files: [] });
      expect(test.cancel).not.toHaveBeenCalled();
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("keeps queued work blocked when the flush rejects", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const flush = vi.fn(async () => { throw new Error("flush failed"); });
    const test = await mount({ onFlushQueued: flush });
    try {
      const input = test.node.querySelector("textarea")!;
      await pressEnter(input);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(test.send).not.toHaveBeenCalled();
      expect(test.cancel).not.toHaveBeenCalled();
      expect(composerQueue(test.sessionId)[0]).toMatchObject({ id: "first", blocked: true });
      expect(test.node.querySelector(".composer-error")?.textContent).toContain("flush failed");
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("ignores repeated Enter throughout interrupt and acknowledgement without losing queue order", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    let finishFlush!: () => void;
    let accept!: () => void;
    const interrupted = new Promise<void>((resolve) => { finishFlush = resolve; });
    const acknowledged = new Promise<undefined>((resolve) => { accept = () => resolve(undefined); });
    const flush = vi.fn(() => interrupted);
    const send = vi.fn<ComposerProps["onSend"]>(async () => { if (send.mock.calls.length === 1) await acknowledged; });
    const test = await mount({ onSend: send, onFlushQueued: flush });
    try {
      const input = test.node.querySelector("textarea")!;
      await pressEnter(input);
      await pressEnter(input);
      expect(flush).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(composerQueue(test.sessionId).map((entry) => entry.id)).toEqual(["first", "second"]);

      await act(async () => finishFlush());
      expect(send).toHaveBeenCalledExactlyOnceWith({ text: "change direction", images: [], files: [] });
      expect(composerQueue(test.sessionId)[0]).toMatchObject({ id: "first", sending: true });
      const actions = [...test.node.querySelectorAll<HTMLButtonElement>(".composer-queue-item:first-child button")];
      expect(actions.length).toBeGreaterThan(0);
      expect(actions.every((button) => button.disabled)).toBe(true);
      await pressEnter(input);
      expect(flush).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();

      await act(async () => accept());
      expect(send.mock.calls.map(([request]) => request.text)).toEqual(["change direction", "keep waiting"]);
      expect(composerQueue(test.sessionId)).toEqual([]);
      expect(test.cancel).not.toHaveBeenCalled();
    } finally { await test.close(); clock.mockRestore(); }
  });

  it.each([
    { running: false, metaKey: false, direct: false },
    { running: true, metaKey: false, direct: false },
    { running: true, metaKey: true, direct: false },
    { running: true, metaKey: false, direct: true },
  ])("retains unresolved input after Escape ($running/$metaKey/$direct)", async ({ running, metaKey, direct }) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    let reject!: (error: Error) => void;
    const pending = new Promise<undefined>((_, fail) => { reject = fail; });
    const send = vi.fn(() => pending);
    const test = await mount({ running, onSend: send });
    try {
      const input = test.node.querySelector("textarea")!;
      if (direct) await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-queue-send")!.click());
      else await pressEnter(input);
      expect(send).toHaveBeenCalledOnce();
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", metaKey, bubbles: true })); });
      expect(composerQueue(test.sessionId).map((entry) => entry.text)).toEqual(["change direction", "keep waiting"]);
      expect(composerQueue(test.sessionId)[1]?.held).toBe(running && !metaKey ? true : undefined);
      expect(test.node.querySelector<HTMLButtonElement>(".composer-queue-pull")?.disabled).toBe(true);
      await act(async () => { reject(new Error("acceptance unknown")); });
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "change direction", blocked: true }),
        expect.objectContaining({ text: "keep waiting" }),
      ]);
      expect(composerQueue(test.sessionId)[0]?.sending).toBeUndefined();
      await pressEnter(input);
      expect(send).toHaveBeenCalledOnce();
      expect(test.cancel).toHaveBeenCalledTimes(running && !metaKey ? 1 : 0);
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("keeps an IME follow-up from submitting twice or releasing the queue", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount();
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = test.node.querySelector("textarea")!;
      input.focus();
      await act(async () => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
      await type(input, "변경해 주세요");
      expect((await pressEnter(input, { isComposing: true })).defaultPrevented).toBe(true);
      await act(async () => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
      await pressEnter(input);
      await nextFrame();
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "변경해 주세요", mode: "followUp" }),
      ]);
      expect(input.value).toBe("");
      expect(test.send).not.toHaveBeenCalled();
      expect(test.flush).not.toHaveBeenCalled();
      expect(test.cancel).not.toHaveBeenCalled();

      await releaseEnter(input);
      expect((await pressEnter(input)).defaultPrevented).toBe(true);
      expect(test.flush).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "변경해 주세요", images: [], files: [] });
      expect(composerQueue(test.sessionId)).toEqual([]);
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("leaves Shift+Enter to the textarea without sending or releasing", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await mount();
    try {
      const input = test.node.querySelector("textarea")!;
      await type(input, "still editing");
      expect((await pressEnter(input, { shiftKey: true })).defaultPrevented).toBe(false);
      expect(input.value).toBe("still editing");
      expect(composerQueue(test.sessionId)).toHaveLength(2);
      expect(test.send).not.toHaveBeenCalled();
      expect(test.flush).not.toHaveBeenCalled();
      expect(test.cancel).not.toHaveBeenCalled();
    } finally { await test.close(); clock.mockRestore(); }
  });
});

describe("queued message Send now", () => {
  async function submit(test: Awaited<ReturnType<typeof mount>>, text: string) {
    const input = test.node.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    return input;
  }

  it.each([
    { text: "/steer change course", preference: "queue" as const },
    { text: "change course", preference: "steer" as const },
  ])("steers $text into the running turn at once under the $preference preference", async ({ text, preference }) => {
    const test = await mount({ runningSubmission: preference });
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = await submit(test, text);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/steer change course", images: [], files: [] });
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "change course", mode: "steer", delivered: true }),
      ]);
      expect(input.value).toBe("");
    } finally { await test.close(); }
  });

  it("queues a plain Enter behind work already held even under the steer preference", async () => {
    const test = await mount({ runningSubmission: "steer" });
    try {
      await submit(test, "after those");
      expect(test.send).not.toHaveBeenCalled();
      expect(composerQueue(test.sessionId).at(-1)).toEqual(expect.objectContaining({ text: "after those", mode: "followUp" }));
    } finally { await test.close(); }
  });

  it("holds /queue above the input until Send now steers it", async () => {
    const test = await mount({ runningSubmission: "steer" });
    try {
      await act(async () => saveComposerQueue(test.sessionId, []));
      const input = await submit(test, "/queue wait for me");
      expect(test.send).not.toHaveBeenCalled();
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ text: "wait for me", mode: "followUp" }),
      ]);
      expect(test.node.querySelector(".composer-queue-text")?.textContent).toBe("wait for me");
      const queue = test.node.querySelector(".composer-queue")!;
      expect(queue.closest("form")).toBeNull();
      expect(queue.nextElementSibling).toBe(test.node.querySelector("form.composer"));
      expect(input.value).toBe("");
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/steer wait for me", images: [], files: [] });
    } finally { await test.close(); }
  });

  it("submits for an unmounted composer the way its Enter would", async () => {
    const sessionId = crypto.randomUUID();
    const send = vi.fn(async () => undefined);
    submitComposerInput(sessionId, { text: "look here", images: [], files: [] }, { running: true, runningSubmission: "steer", send });
    expect(send).toHaveBeenCalledExactlyOnceWith({ text: "/steer look here", images: [], files: [] });
    submitComposerInput(sessionId, { text: "later", images: [], files: [] }, { running: true, runningSubmission: "queue", send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(composerQueue(sessionId)).toEqual([
      expect.objectContaining({ text: "look here", mode: "steer", delivered: true }),
      expect.objectContaining({ text: "later", mode: "followUp" }),
    ]);
    saveComposerQueue(sessionId, []);
  });

  it("sends /btw right away instead of holding it behind the turn or the queue", async () => {
    const test = await mount();
    try {
      const input = test.node.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "/btw what changed?");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/btw what changed?", images: [], files: [] });
      expect(composerQueue(test.sessionId)).toHaveLength(2);
    } finally { await test.close(); }
  });

  it("keeps the row until acceptance, steers only that entry, and never stops the turn", async () => {
    let accept!: () => void;
    const send = vi.fn(() => new Promise<undefined>((resolve) => { accept = () => resolve(undefined); }));
    const test = await mount({ onSend: send });
    try {
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      expect(send).toHaveBeenCalledExactlyOnceWith({ text: "/steer change direction", images: [], files: [] });
      expect(composerQueue(test.sessionId)).toHaveLength(2);
      expect(test.cancel).not.toHaveBeenCalled();
      expect(test.flush).not.toHaveBeenCalled();
      await act(async () => accept());
      expect(composerQueue(test.sessionId)).toEqual([
        expect.objectContaining({ id: "first", text: "change direction", mode: "steer", delivered: true }),
        expect.objectContaining({ id: "second" }),
      ]);
      expect(test.node.querySelector(".composer-queue-item--delivered")?.textContent).toContain("change direction");
    } finally { await test.close(); }
  });

  it("leaves no waiting chip when the agent confirms the steer before the send call returns", async () => {
    let accept!: () => void;
    const send = vi.fn(() => new Promise<undefined>((resolve) => { accept = () => resolve(undefined); }));
    const test = await mount({ onSend: send });
    try {
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      await act(async () => acknowledgeDeliveredSteer(test.sessionId, "/steer change direction"));
      expect(composerQueue(test.sessionId).map((entry) => entry.id)).toEqual(["second"]);
      await act(async () => accept());
      expect(composerQueue(test.sessionId).map((entry) => entry.id)).toEqual(["second"]);
      expect(test.node.querySelector(".composer-queue-item--delivered")).toBeNull();
    } finally { await test.close(); }
  });

  it("drops the entry instead of waiting on it when the steer started a new turn", async () => {
    const test = await mount({ onSend: vi.fn(async () => "prompt" as const) });
    try {
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      expect(composerQueue(test.sessionId).map((entry) => entry.id)).toEqual(["second"]);
      expect(test.node.querySelector(".composer-queue-item--delivered")).toBeNull();
    } finally { await test.close(); }
  });

  it("retains a failed send for review rather than automatically retrying it", async () => {
    const test = await mount({ onSend: async () => { throw new Error("unknown delivery"); } });
    try {
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      expect(composerQueue(test.sessionId)[0]).toMatchObject({ id: "first", blocked: true });
      expect((test.node.querySelector(".composer-queue-send") as HTMLButtonElement).disabled).toBe(true);
      expect(test.node.textContent).toContain("change direction");
    } finally { await test.close(); }
  });

  it("disables every queued action for read-only clients", async () => {
    const test = await mount({ readOnly: true });
    try {
      const buttons = [...test.node.querySelectorAll<HTMLButtonElement>(".composer-queue-item button")];
      expect(buttons.length).toBe(12);
      expect(buttons.every((button) => button.disabled)).toBe(true);
      expect(test.send).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it("sends a normal prompt when the turn has already ended", async () => {
    const test = await mount({ running: false });
    try {
      await act(async () => (test.node.querySelector(".composer-queue-send") as HTMLButtonElement).click());
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "change direction", images: [], files: [] });
      expect(test.flush).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });
});

describe("composer draft prefill", () => {
  const notice = "전송 결과를 확인할 수 없습니다";

  async function type(node: HTMLElement, text: string): Promise<HTMLTextAreaElement> {
    const input = node.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  }

  it("merges a prefill into the mounted draft without sending it or warning", async () => {
    const test = await mount({ running: false });
    try {
      const input = await type(test.node, "already typed");
      await act(async () => prefillComposerDraft(test.sessionId, "issue body"));
      expect(input.value).toBe("issue body\nalready typed");
      expect(test.node.querySelector(".composer-error")).toBeNull();
      expect(test.send).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it("waits for a composer that mounts after the prefill", async () => {
    const sessionId = crypto.randomUUID();
    prefillComposerDraft(sessionId, "deep link prompt");
    const test = await mount({ sessionId, running: false });
    try {
      expect(test.node.querySelector("textarea")!.value).toBe("deep link prompt");
      expect(test.node.querySelector(".composer-error")).toBeNull();
      expect(test.send).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });

  it("still warns when the recovered text is a rejected send", async () => {
    const test = await mount({ running: false });
    try {
      await act(async () =>
        publishComposerDraftRecovery(test.sessionId, { text: "lost request", images: [], files: [] }),
      );
      expect(test.node.querySelector("textarea")!.value).toBe("lost request");
      expect(test.node.querySelector(".composer-error")?.textContent).toContain(notice);
    } finally { await test.close(); }
  });
});

describe("telling the running turn which way to go", () => {
  async function steering(overrides: Partial<ComposerProps> = {}) {
    const handle = createRef<ComposerHandle>();
    const test = await mount({ ref: handle, ...overrides });
    await act(async () => saveComposerQueue(test.sessionId, []));
    const input = test.node.querySelector("textarea")!;
    return { ...test, handle, input, focusForSteer: () => { let result = false; act(() => { result = handle.current!.focusForSteer(); }); return result; } };
  }

  it("prefills /steer through the composer's own state where a plain submission would wait for the turn's end", async () => {
    const test = await steering({ runningSubmission: "queue" });
    try {
      expect(test.focusForSteer()).toBe(true);
      expect(test.input.value).toBe("/steer ");
      expect(document.activeElement).toBe(test.input);
      expect(test.input.selectionStart).toBe(7);
      await test.close();
      expect(composerSnapshots.get(test.sessionId)?.value).toBe("/steer ");
    } finally { composerSnapshots.delete(test.sessionId); }
  });

  it("puts the prefix in front of what is already typed, once, with the caret at the end", async () => {
    const test = await steering({ runningSubmission: "queue" });
    try {
      await type(test.input, "try the other API");
      expect(test.focusForSteer()).toBe(true);
      expect(test.input.value).toBe("/steer try the other API");
      expect(test.input.selectionStart).toBe("/steer try the other API".length);
      expect(test.focusForSteer()).toBe(true);
      expect(test.input.value).toBe("/steer try the other API");
      await type(test.input, "/queue later");
      test.focusForSteer();
      expect(test.input.value).toBe("/steer later");
    } finally { await test.close(); }
  });

  it("only focuses when a plain submission already steers", async () => {
    const test = await steering({ runningSubmission: "steer" });
    try {
      await type(test.input, "draft");
      expect(test.focusForSteer()).toBe(true);
      expect(test.input.value).toBe("draft");
      expect(document.activeElement).toBe(test.input);
      expect(test.input.selectionStart).toBe(5);
    } finally { await test.close(); }
  });

  it("prefills in steer mode too while something is held ahead, which a plain submission would join", async () => {
    const test = await steering({ runningSubmission: "steer" });
    try {
      await act(async () => saveComposerQueue(test.sessionId, [
        { id: "held", text: "later", mode: "followUp", label: "Queued", images: [], files: [] },
      ]));
      expect(test.focusForSteer()).toBe(true);
      expect(test.input.value).toBe("/steer ");
    } finally { await test.close(); }
  });

  it("has no handle once it is unmounted", async () => {
    const test = await steering();
    await test.close();
    expect(test.handle.current).toBeNull();
  });
});

describe("a /steer prefix left on the draft after the turn ended", () => {
  async function idle(running: boolean) {
    const test = await mount({ running });
    await act(async () => saveComposerQueue(test.sessionId, []));
    return { ...test, input: test.node.querySelector("textarea")! };
  }

  it("is dropped, and the rest is sent as an ordinary message", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await idle(false);
    try {
      await type(test.input, "/steer try the other API");
      await pressEnter(test.input);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "try the other API", images: [], files: [] });
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("sends nothing for a bare /steer", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await idle(false);
    try {
      await type(test.input, "/steer ");
      await pressEnter(test.input);
      expect(test.send).not.toHaveBeenCalled();
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("is kept while the turn still runs, where it steers", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await idle(true);
    try {
      await type(test.input, "/steer try the other API");
      await pressEnter(test.input);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/steer try the other API", images: [], files: [] });
    } finally { await test.close(); clock.mockRestore(); }
  });

  it("leaves a word that only starts like it alone", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const test = await idle(false);
    try {
      await type(test.input, "/steering committee notes");
      await pressEnter(test.input);
      expect(test.send).toHaveBeenCalledExactlyOnceWith({ text: "/steering committee notes", images: [], files: [] });
    } finally { await test.close(); clock.mockRestore(); }
  });
});

describe("acknowledgeDeliveredSteer", () => {
  it("clears a delivered or in-flight entry but keeps a held one with the same text", () => {
    const sessionId = crypto.randomUUID();
    saveComposerQueue(sessionId, [
      { id: "flying", text: "check it", mode: "followUp", label: "Queued", images: [], files: [], sending: true },
      { id: "held", text: "check it", mode: "followUp", label: "Queued", images: [], files: [] },
    ]);
    acknowledgeDeliveredSteer(sessionId, "check it");
    expect(composerQueue(sessionId).map((entry) => entry.id)).toEqual(["held"]);
    acknowledgeDeliveredSteer(sessionId, "check it");
    expect(composerQueue(sessionId).map((entry) => entry.id)).toEqual(["held"]);
    saveComposerQueue(sessionId, []);
  });
});

describe("withoutIdleSteerPrefix", () => {
  it("drops the prefix only when no turn is running", () => {
    expect(withoutIdleSteerPrefix("/steer go left", false)).toBe("go left");
    expect(withoutIdleSteerPrefix("/steer   go left", false)).toBe("go left");
    expect(withoutIdleSteerPrefix("/steer", false)).toBe("");
    expect(withoutIdleSteerPrefix("/steer go left", true)).toBe("/steer go left");
    expect(withoutIdleSteerPrefix("go /steer left", false)).toBe("go /steer left");
    expect(withoutIdleSteerPrefix("/steering", false)).toBe("/steering");
  });
});
