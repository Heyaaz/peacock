/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolActivity } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { ApprovalDock, type ApprovalDockProps } from "./approval-dock";
import { SETTLE_MS } from "./approval-choice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let now = 0;

beforeEach(() => {
  now = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  setLanguageMode("ko");
});

const OPTIONS = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "allow_session", kind: "allow_session", name: "Allow for this session" },
  { optionId: "reject_once", kind: "reject_once", name: "Reject" },
] as const;

const bash = (overrides: Partial<ToolActivity> = {}): ToolActivity => ({
  id: "call-1",
  sessionId: "session-1",
  kind: "tool",
  name: "bash",
  description: "Run the retry tests",
  command: JSON.stringify({ command: "bun test retry.test.ts" }),
  status: "approval-required",
  createdAt: "now",
  permissionOptions: [...OPTIONS],
  ...overrides,
});

function render(
  props: Partial<ApprovalDockProps> & { pending?: ToolActivity[] } = {},
) {
  const onResolveTool = "onResolveTool" in props ? props.onResolveTool : vi.fn();
  const onReveal = "onReveal" in props ? props.onReveal : vi.fn();
  const onFocusChange = "onFocusChange" in props ? props.onFocusChange : vi.fn();
  const pending = props.pending ?? [bash()];
  const nextProps: ApprovalDockProps = {
    pending,
    onReveal: onReveal!,
    onFocusChange: onFocusChange!,
    ...(onResolveTool ? { onResolveTool } : {}),
    ...props,
  };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const update = (updateProps: Partial<ApprovalDockProps>) => {
    act(() => {
      root!.render(createElement(ApprovalDock, { ...nextProps, ...updateProps }));
    });
  };
  act(() => {
    root!.render(createElement(ApprovalDock, nextProps));
  });
  return {
    container,
    update,
    onResolveTool,
    onReveal,
    onFocusChange,
  };
}

const choices = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>("button[data-approval-option]")];
const pickedLabel = (container: HTMLElement) =>
  choices(container).find((button) => button.dataset.picked === "true")?.textContent;
const buttonNamed = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === label,
  );
const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
  });
const pointerClick = (button: HTMLElement) =>
  act(() => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("approval dock", () => {
  it("renders nothing when no approval is pending", () => {
    const { container } = render({ pending: [] });
    expect(container.innerHTML).toBe("");
  });

  it("keeps the location-only banner when the caller supplies no way to answer", () => {
    const { container } = render({ onResolveTool: undefined });
    expect(container.querySelector(".approval-dock")).toBeNull();
    expect(container.querySelector(".approval-banner")?.textContent).toContain("승인 대기 1건");
  });

  it("names the pending count and whose call it is", () => {
    const { container } = render({
      pending: [bash(), bash({ id: "call-2", sessionId: "session-1" })],
      focusedId: "call-2",
      agentName: "Codex",
      projectLabel: "peacock",
      sessionTitle: "retry guard",
    });
    expect(container.querySelector(".approval-dock-heading > strong")?.textContent).toBe(
      "승인 대기 2개",
    );
    expect(container.querySelector(".approval-dock-context")?.textContent).toBe(
      "Codex · peacock · retry guard",
    );
  });

  it("shows the focused call's command as the card reads it", () => {
    const { container } = render({
      pending: [bash(), bash({ id: "call-2", command: JSON.stringify({ command: "git status" }) })],
      focusedId: "call-2",
    });
    expect(container.querySelector(".tool-approval-fields dt")?.textContent).toBe("실행할 명령");
    expect(container.querySelector(".tool-approval-fields dd")?.textContent).toBe("git status");
  });

  it("shows a diff as a diff, not as text", () => {
    const { container } = render({
      pending: [
        bash({
          name: "edit",
          description: "Edit retry.test.ts",
          command: JSON.stringify({ file_path: "retry.test.ts" }),
          diff: "--- a/retry.test.ts\n+++ b/retry.test.ts\n@@ -1 +1 @@\n-old\n+new",
          targetPath: "retry.test.ts",
        }),
      ],
    });
    expect(container.querySelector(".tool-diff")).not.toBeNull();
    expect(container.querySelector(".tool-diff-body")?.textContent).toContain("+new");
  });

  it("offers only the choices the runtime supplied, in its order", () => {
    const { container } = render({
      pending: [
        bash({
          permissionOptions: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        }),
      ],
    });
    expect(choices(container).map((button) => button.textContent)).toEqual(["이번만 허용", "거절"]);
    expect(choices(container)[0]?.className).toBe("button-primary");
  });

  it("advertises the number keys it owns from the page", () => {
    const { container } = render();
    expect(choices(container)[0]?.getAttribute("aria-keyshortcuts")).toBe("1");
    expect(choices(container)[0]?.dataset.key).toBe("1");
  });

  it("explains an auto-denied call when the runtime supplied no choices", () => {
    const onOpenSettings = vi.fn();
    const { container } = render({
      pending: [bash({ permissionOptions: undefined })],
      autoDenyHint: { message: "현재 권한 모드 때문에 자동 거부됨", onOpenSettings },
    });
    expect(choices(container)).toEqual([]);
    expect(container.textContent).toContain("현재 권한 모드 때문에 자동 거부됨");
    act(() => buttonNamed(container, "설정 열기")!.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("does not take focus when it appears", () => {
    render();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("answering from the dock", () => {
  it("holds a pointer click back until the dock has held still", () => {
    const { container, onResolveTool } = render();
    pointerClick(choices(container)[0]!);
    expect(onResolveTool).not.toHaveBeenCalled();
    now += SETTLE_MS;
    pointerClick(choices(container)[0]!);
    expect(onResolveTool).toHaveBeenCalledWith("call-1", "allow_once", undefined);
  });

  it("never holds back a key press on the focused choice", () => {
    const { container, onResolveTool } = render();
    act(() => choices(container)[0]!.click());
    expect(onResolveTool).toHaveBeenCalledTimes(1);
  });

  it("carries a rejection note only with a rejection", () => {
    const { container, onResolveTool } = render();
    const note = container.querySelector<HTMLInputElement>(
      "input[aria-label='거절할 때 에이전트에게 남길 말']",
    )!;
    type(note, "use the fixture instead");
    now += SETTLE_MS;
    pointerClick(choices(container)[0]!);
    expect(onResolveTool).toHaveBeenLastCalledWith("call-1", "allow_once", undefined);
    pointerClick(choices(container)[2]!);
    expect(onResolveTool).toHaveBeenLastCalledWith("call-1", "reject_once", "use the fixture instead");
  });

  it("offers a command rule for a shell call, guarded the same way", () => {
    const { container, onResolveTool } = render();
    const rule = buttonNamed(container, "앞부분 항상 허용")!;
    pointerClick(rule);
    expect(onResolveTool).not.toHaveBeenCalled();
    now += SETTLE_MS;
    pointerClick(rule);
    expect(onResolveTool).toHaveBeenCalledWith("call-1", "allow_once", undefined, {
      prefix: "bun test",
    });
  });

  it("moves and picks by number inside the dock without answering", () => {
    const { container, onResolveTool } = render();
    const [first] = choices(container);
    key(first!, "3");
    expect(pickedLabel(container)).toBe("거절");
    expect(document.activeElement).toBe(choices(container)[2]);
    key(choices(container)[2]!, "ArrowDown");
    expect(pickedLabel(container)).toBe("이번만 허용");
    expect(onResolveTool).not.toHaveBeenCalled();
  });

  it("leaves modified keys and text entry alone", () => {
    const { container } = render();
    const [first] = choices(container);
    key(first!, "3", { metaKey: true });
    key(first!, "3", { ctrlKey: true });
    expect(pickedLabel(container)).toBe("이번만 허용");
    const note = container.querySelector<HTMLInputElement>(
      "input[aria-label='거절할 때 에이전트에게 남길 말']",
    )!;
    key(note, "3");
    expect(pickedLabel(container)).toBe("이번만 허용");
  });
});

describe("moving between pending calls", () => {
  it("reveals the focused call without answering it", () => {
    const { container, onReveal, onFocusChange, onResolveTool } = render();
    act(() => buttonNamed(container, "해당 위치로 이동")!.click());
    expect(onReveal).toHaveBeenCalledWith("call-1");
    expect(onFocusChange).toHaveBeenCalledWith("call-1");
    expect(onResolveTool).not.toHaveBeenCalled();
  });

  it("cycles to the next pending call only when more than one waits", () => {
    const { container, onReveal, onFocusChange } = render({
      pending: [bash(), bash({ id: "call-2" })],
    });
    expect(buttonNamed(container, "다음 대기 (2)")).toBeDefined();
    act(() => buttonNamed(container, "다음 대기 (2)")!.click());
    expect(onFocusChange).toHaveBeenCalledWith("call-2");
    expect(onReveal).toHaveBeenCalledWith("call-2");
  });

  it("drops a comment and a pick that belonged to the call before it", () => {
    const { container, update } = render({
      pending: [bash(), bash({ id: "call-2" })],
    });
    type(
      container.querySelector<HTMLInputElement>(
        "input[aria-label='거절할 때 에이전트에게 남길 말']",
      )!,
      "for the first call",
    );
    key(choices(container)[0]!, "2");
    expect(pickedLabel(container)).toBe("이 세션 동안 허용");
    update({ focusedId: "call-2" });
    expect(pickedLabel(container)).toBe("이번만 허용");
    expect(
      container.querySelector<HTMLInputElement>(
        "input[aria-label='거절할 때 에이전트에게 남길 말']",
      )?.value,
    ).toBe("");
  });
});
