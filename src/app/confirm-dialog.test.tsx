/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { confirmChoice } from "./confirm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function dialog(): HTMLElement {
  const element = document.querySelector('[role="alertdialog"]');
  if (!(element instanceof HTMLElement)) throw new Error("confirm dialog did not mount");
  return element;
}

async function open(message: string, detail?: string): Promise<{ answer: Promise<boolean> }> {
  let answer!: Promise<boolean>;
  await act(async () => {
    answer = confirmChoice(message, detail);
  });
  return { answer };
}

function button(label: string): HTMLButtonElement {
  const found = [...dialog().querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  if (!found) throw new Error(`missing ${label} button`);
  return found;
}

describe("confirmChoice without the desktop bridge", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders an in-app dialog instead of window.confirm and resolves true on confirm", async () => {
    const { answer } = await open("그래도 다시 시도할까요?", "중복 실행될 수 있습니다.");
    expect(dialog().textContent).toContain("그래도 다시 시도할까요?");
    expect(dialog().textContent).toContain("중복 실행될 수 있습니다.");
    expect(document.activeElement).toBe(button("확인"));
    await act(async () => button("확인").click());
    await expect(answer).resolves.toBe(true);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("resolves false on cancel", async () => {
    const { answer } = await open("삭제할까요?");
    await act(async () => button("취소").click());
    await expect(answer).resolves.toBe(false);
  });

  it("resolves false on Escape", async () => {
    const { answer } = await open("삭제할까요?");
    await act(async () => {
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await expect(answer).resolves.toBe(false);
  });

  it("keeps Tab focus inside the dialog", async () => {
    const { answer } = await open("삭제할까요?");
    await act(async () => {
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(button("취소"));
    await act(async () => button("취소").click());
    await expect(answer).resolves.toBe(false);
  });
});
