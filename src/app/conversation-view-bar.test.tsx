/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationViewBar } from "./conversation-view-bar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

describe("ConversationViewBar", () => {
  it("labels the per-conversation setting and reports its selection", async () => {
    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(ConversationViewBar, { value: "reader", onChange }));
    });
    expect(host.querySelector(".conversation-view-bar__label")?.textContent).toBe("대화 표시 방식");
    expect(host.querySelector(".conversation-view-bar__hint")?.textContent).toBe("이 대화에만 적용");
    const trigger = host.querySelector<HTMLButtonElement>(".dropdown-trigger")!;
    expect(trigger.textContent).toContain("리더");
    await act(async () => trigger.click());
    const option = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (button) => button.textContent?.includes("상세"),
    )!;
    await act(async () => option.click());
    expect(onChange).toHaveBeenCalledWith("detailed");
  });
});
