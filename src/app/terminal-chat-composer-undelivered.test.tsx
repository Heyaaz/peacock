/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageDelivery, SessionCapabilities } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import {
  forgetUndeliveredMessage,
  readStoredDraft,
  returnUndeliveredMessage,
  writeStoredDraft,
} from "../composer-draft-store";
import { TerminalChatComposer } from "./terminal-chat-composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DETAIL = "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.";
const HANDOFF = "# 이어받은 작업\n\nfix the parser";

let root: Root | undefined;
let ids = 0;
const nextId = () => `terminal-undelivered-${(ids += 1)}`;

const unmount = () => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
};

afterEach(() => {
  unmount();
  for (let index = 1; index <= ids; index += 1) forgetUndeliveredMessage(`terminal-undelivered-${index}`);
  window.localStorage.clear();
});

async function mount(id: string, onSend = vi.fn(async (_text: string): Promise<MessageDelivery> => "prompt")) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      createElement(TerminalChatComposer, {
        session: { id, title: "alpha", status: "idle" } as AgentSession,
        capabilities: { send: true, cancel: true } as SessionCapabilities,
        agentName: "Claude Code",
        onSend,
        onCancel: async () => undefined,
        onOpenTerminal: () => undefined,
      }),
    ),
  );
  const textarea = container.querySelector("textarea")!;
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const enter = () =>
    act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
  const error = () => container.querySelector(".composer-error")?.textContent ?? "";
  const shown = () => container.querySelector(".composer-undelivered")?.textContent;
  return { textarea, type, enter, error, shown, onSend };
}

const give = (id: string, uncertain = false) =>
  act(async () => returnUndeliveredMessage(id, { text: HANDOFF, detail: DETAIL, uncertain }));

describe("a first message that did not reach the terminal", () => {
  it("is put back in the input of its session, with why, and is not sent by itself", async () => {
    const id = nextId();
    await give(id);
    const f = await mount(id);
    expect(f.textarea.value).toBe(HANDOFF);
    expect(f.error()).toBe(`첫 메시지를 보내지 못했습니다: ${DETAIL}`);
    expect(f.shown()).toBeUndefined();
    expect(f.onSend).not.toHaveBeenCalled();
  });

  it("appears in a composer that is already open", async () => {
    const id = nextId();
    const f = await mount(id);
    await give(id);
    expect(f.textarea.value).toBe(HANDOFF);
  });

  it("says so when it cannot tell whether the message was sent", async () => {
    const id = nextId();
    await give(id, true);
    const f = await mount(id);
    expect(f.error()).toContain("전송됐는지 확인할 수 없습니다");
    expect(f.error()).toContain(DETAIL);
    expect(f.onSend).not.toHaveBeenCalled();
  });

  it("leaves what is being typed alone and shows the message beside it", async () => {
    const id = nextId();
    const f = await mount(id);
    await f.type("my own words");
    await give(id);
    expect(f.textarea.value).toBe("my own words");
    expect(f.shown()).toBe(HANDOFF);
  });

  it("does not overwrite a draft that was already kept", async () => {
    const id = nextId();
    writeStoredDraft(id, { text: "an older draft", pastes: [], attachments: [] });
    await give(id);
    expect(readStoredDraft(id)?.text).toBe("an older draft");
    const f = await mount(id);
    expect(f.textarea.value).toBe("an older draft");
    expect(f.shown()).toBe(HANDOFF);
  });

  it("is gone once the person sends it", async () => {
    const id = nextId();
    await give(id);
    const f = await mount(id);
    await f.enter();
    expect(f.onSend).toHaveBeenCalledExactlyOnceWith(HANDOFF);
    expect(f.textarea.value).toBe("");
    expect(f.error()).toBe("");
    expect(readStoredDraft(id)).toBeUndefined();
    unmount();
    expect((await mount(id)).textarea.value).toBe("");
  });

  it("comes into the input after something else is sent first", async () => {
    const id = nextId();
    const f = await mount(id);
    await f.type("my own words");
    await give(id);
    await f.enter();
    expect(f.onSend).toHaveBeenCalledExactlyOnceWith("my own words");
    expect(f.textarea.value).toBe(HANDOFF);
    expect(f.shown()).toBeUndefined();
  });

  it("keeps the edits made to it when the session is left and opened again", async () => {
    const id = nextId();
    await give(id);
    const f = await mount(id);
    await f.type("trimmed down");
    unmount();
    expect((await mount(id)).textarea.value).toBe("trimmed down");
  });
});
