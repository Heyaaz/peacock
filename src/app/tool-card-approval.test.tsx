/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolActivity } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { ToolCard } from "./transcript-tool-card";
import { SETTLE_MS } from "./approval-choice";
import { ActiveApprovalContext, ApprovalDecisionContext } from "./use-approval-choice";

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

const mail = (overrides: Partial<ToolActivity> = {}): ToolActivity => ({
  id: "call-1",
  sessionId: "session-1",
  kind: "tool",
  name: "send_email",
  description: "Send an email",
  command: JSON.stringify({ to: ["sam@example.test"], subject: "Lunch", body: "Noon?", dryRun: false, retries: 2 }),
  status: "approval-required",
  createdAt: "now",
  permissionOptions: [...OPTIONS],
  ...overrides,
});

function render(tool: ToolActivity, { activeId, onResolve = vi.fn() }: { activeId?: string; onResolve?: ReturnType<typeof vi.fn> } = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(ActiveApprovalContext.Provider, { value: activeId }, createElement(ToolCard, { tool, onResolve })),
    );
  });
  return { container, onResolve };
}

const choices = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>("button[data-approval-option]")];
const pickedLabel = (container: HTMLElement) =>
  choices(container).find((button) => button.dataset.picked === "true")?.textContent;
const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
  });
const pointerClick = (button: HTMLElement) =>
  act(() => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });

describe("approval card arguments", () => {
  it("says what the call would do in words, never as JSON", () => {
    const { container } = render(mail());
    const lines = [...container.querySelectorAll(".tool-approval-fields > div")].map((row) => row.textContent);
    expect(lines).toEqual(["받는 사람sam@example.test", "메일 제목Lunch", "내용Noon?"]);
    expect(container.textContent).not.toMatch(/[{}]|"to"|"subject"/u);
  });

  it("folds an argument it has no words for into a key: value list", () => {
    const { container } = render(mail());
    const rest = container.querySelector<HTMLDetailsElement>("details.tool-approval-rest")!;
    expect(rest.open).toBe(false);
    expect(rest.querySelector("summary")?.textContent).toBe("기타 항목 2개");
    expect([...rest.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["dryRun: false", "retries: 2"]);
  });

  it("shows a shell call's command under its name", () => {
    const { container } = render(mail({ name: "bash", command: JSON.stringify({ command: "git status --short" }) }));
    expect(container.querySelector(".tool-approval-fields dt")?.textContent).toBe("실행할 명령");
    expect(container.querySelector(".tool-approval-fields dd")?.textContent).toBe("git status --short");
  });

  it("shows a long command whole and puts a visible 잘림 mark on a value it cut", () => {
    const command = `echo ${"x".repeat(2_500)}`;
    const { container } = render(
      mail({ name: "bash", command: JSON.stringify({ command, note: "n".repeat(400), content: "c".repeat(1_500) }) }),
    );
    const rows = [...container.querySelectorAll(".tool-approval-fields > div")];
    const commandRow = rows.find((row) => row.querySelector("dt")?.textContent === "실행할 명령");
    expect(commandRow?.querySelector("dd")?.textContent).toBe(command);
    expect(commandRow?.querySelector(".tool-approval-cut")).toBeNull();
    const contentRow = rows.find((row) => row.querySelector("dt")?.textContent === "내용");
    expect(contentRow?.querySelector(".tool-approval-cut")?.textContent).toBe("잘림");
    expect(container.querySelector("details.tool-approval-rest li .tool-approval-cut")?.textContent).toBe("잘림");
  });

  it("shows no argument lines once the call is decided", () => {
    const { container } = render(mail({ status: "approved", permissionOptions: undefined }));
    expect(container.querySelector(".tool-approval-fields")).toBeNull();
  });
});

describe("approval card choices", () => {
  it("numbers the choices and starts on the first", () => {
    const { container } = render(mail());
    expect(choices(container).map((button) => button.dataset.key)).toEqual(["1", "2", "3"]);
    expect(choices(container).map((button) => button.getAttribute("aria-keyshortcuts"))).toEqual(["1", "2", "3"]);
    expect(pickedLabel(container)).toBe("이번만 허용");
    expect(choices(container).map((button) => button.tabIndex)).toEqual([0, -1, -1]);
  });

  it("starts on the narrowest allow when the runtime lists broader ones first, and keeps the numbers in listed order", () => {
    const { container } = render(
      mail({
        permissionOptions: [
          { optionId: "grant-folder", kind: "allow_session", name: "Approve Directory: src", grant: { scope: "folder", target: "src" } },
          { optionId: "allow_session", kind: "allow_session", name: "Allow for this session" },
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      }),
    );
    expect(choices(container).map((button) => button.dataset.key)).toEqual(["1", "2", "3", "4"]);
    expect(pickedLabel(container)).toBe("이번만 허용");
    expect(choices(container).map((button) => button.tabIndex)).toEqual([-1, -1, 0, -1]);
    // Tab lands on it, so Enter answers it
    expect(choices(container).find((button) => button.tabIndex === 0)?.textContent).toBe("이번만 허용");
  });

  it("starts on the first choice when no choice is this-time-only", () => {
    const { container } = render(
      mail({
        permissionOptions: [
          { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      }),
    );
    expect(pickedLabel(container)).toBe("항상 허용");
  });

  it("does not move the pick when the pointer passes over a choice", () => {
    const { container, onResolve } = render(mail());
    const [, second] = choices(container);
    act(() => {
      for (const type of ["pointerover", "pointerenter", "pointermove", "mouseover", "mouseenter", "mousemove"])
        second!.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
    expect(pickedLabel(container)).toBe("이번만 허용");
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("picks by number from the page when this is the card the banner points at, and does not answer", () => {
    const { container, onResolve } = render(mail(), { activeId: "call-1" });
    key(document.body, "3");
    expect(pickedLabel(container)).toBe("거절");
    expect(document.activeElement).toBe(choices(container)[2]);
    key(document.body, "9");
    expect(pickedLabel(container)).toBe("거절");
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("takes the number keys while the conversation's own scroller has the focus", () => {
    // It holds the focus after the way back to the newest content is used from the keyboard, and
    // holds no control: it is the page as far as these keys go, not another control's.
    const scroller = document.createElement("div");
    scroller.className = "transcript";
    document.body.append(scroller);
    const { container } = render(mail(), { activeId: "call-1" });
    key(scroller, "2");
    expect(pickedLabel(container)).toBe("이 세션 동안 허용");
  });

  it("still leaves the number keys alone on any other part of the conversation", () => {
    const column = document.createElement("div");
    column.className = "transcript-column";
    document.body.append(column);
    const { container } = render(mail(), { activeId: "call-1" });
    key(column, "2");
    expect(pickedLabel(container)).toBe("이번만 허용");
  });

  it("leaves the number keys alone while another card is the one pointed at", () => {
    const { container } = render(mail(), { activeId: "call-2" });
    key(document.body, "2");
    expect(pickedLabel(container)).toBe("이번만 허용");
  });

  it("takes the number keys from a choice that has focus, whichever card is pointed at", () => {
    const { container } = render(mail(), { activeId: "call-2" });
    key(choices(container)[0]!, "2");
    expect(pickedLabel(container)).toBe("이 세션 동안 허용");
  });

  it("leaves digits to a text field and ignores modified or composing keys", () => {
    const { container } = render(mail(), { activeId: "call-1" });
    const comment = container.querySelector<HTMLInputElement>("input[aria-label='거절할 때 에이전트에게 남길 말']")!;
    key(comment, "2");
    key(document.body, "2", { metaKey: true });
    key(document.body, "2", { ctrlKey: true });
    key(document.body, "2", { altKey: true });
    expect(pickedLabel(container)).toBe("이번만 허용");
    const outside = document.createElement("input");
    document.body.append(outside);
    key(outside, "2");
    expect(pickedLabel(container)).toBe("이번만 허용");
  });

  it("leaves the number keys alone behind a modal dialog", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    const { container } = render(mail(), { activeId: "call-1" });
    key(document.body, "2");
    expect(pickedLabel(container)).toBe("이번만 허용");
  });

  it("moves between the choices with the arrow keys, wrapping at both ends", () => {
    const { container } = render(mail());
    const buttons = choices(container);
    act(() => buttons[0]!.focus());
    key(buttons[0]!, "ArrowDown");
    expect(pickedLabel(container)).toBe("이 세션 동안 허용");
    expect(document.activeElement).toBe(buttons[1]);
    key(buttons[1]!, "ArrowDown");
    key(buttons[2]!, "ArrowDown");
    expect(pickedLabel(container)).toBe("이번만 허용");
    key(buttons[0]!, "ArrowUp");
    expect(pickedLabel(container)).toBe("거절");
  });

  it("leaves the arrow keys to the conversation anywhere but on a choice", () => {
    const { container } = render(mail(), { activeId: "call-1" });
    const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(pickedLabel(container)).toBe("이번만 허용");
  });

  it("answers with the picked choice when its button is pressed from the keyboard", () => {
    const { container, onResolve } = render(mail());
    const buttons = choices(container);
    key(buttons[0]!, "ArrowDown");
    // Enter on a focused button is a click with no pointer behind it
    act(() => (document.activeElement as HTMLElement).click());
    expect(onResolve).toHaveBeenCalledWith("call-1", "allow_session", undefined);
  });

  it("stops taking keys once the call is decided", () => {
    const { container } = render(mail(), { activeId: "call-1" });
    act(() => {
      root!.render(
        createElement(
          ActiveApprovalContext.Provider,
          { value: "call-1" },
          createElement(ToolCard, { tool: mail({ status: "approved", permissionOptions: undefined }), onResolve: vi.fn() }),
        ),
      );
    });
    const event = new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector("button[data-approval-option]")).toBeNull();
  });

  it("stands its choices down while the pane's approval dock owns the decision", () => {
    const { container } = render(mail());
    expect(choices(container)).toHaveLength(3);
    act(() => {
      root!.render(
        createElement(
          ApprovalDecisionContext.Provider,
          { value: "dock" },
          createElement(ToolCard, { tool: mail(), onResolve: vi.fn() }),
        ),
      );
    });
    expect(container.querySelector("button[data-approval-option]")).toBeNull();
    expect(container.textContent).toContain("입력창 아래 승인 패널에서 결정");
  });
});

describe("a click right after the card moved", () => {
  it("is not an answer until the card has held still", () => {
    const { container, onResolve } = render(mail());
    const [first] = choices(container);
    pointerClick(first!);
    expect(onResolve).not.toHaveBeenCalled();
    now += SETTLE_MS;
    pointerClick(first!);
    expect(onResolve).toHaveBeenCalledWith("call-1", "allow_once", undefined);
  });

  it("holds back a click on a rule button the same way", () => {
    const { container, onResolve } = render(mail({ name: "bash", command: JSON.stringify({ command: "git status" }) }));
    const rule = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "앞부분 항상 허용")!;
    pointerClick(rule);
    expect(onResolve).not.toHaveBeenCalled();
    now += SETTLE_MS;
    pointerClick(rule);
    expect(onResolve).toHaveBeenCalledWith("call-1", "allow_once", undefined, { prefix: "git status" });
  });

  it("never holds back a key press on the focused button", () => {
    const { container, onResolve } = render(mail());
    act(() => choices(container)[0]!.click());
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("starts the hold again when the card is moved without the person scrolling", async () => {
    const { container, onResolve } = render(mail());
    const article = container.querySelector("article")!;
    let top = 300;
    article.getBoundingClientRect = () => ({ top }) as DOMRect;
    now += SETTLE_MS;
    const frames = async () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 40))));
    // a first reading at the settled position, then the transcript measures a row above and shifts it
    act(() => void window.dispatchEvent(new Event("scroll")));
    await frames();
    top = 340;
    now += 10;
    act(() => void window.dispatchEvent(new Event("scroll")));
    await frames();
    pointerClick(choices(container)[0]!);
    expect(onResolve).not.toHaveBeenCalled();
    now += SETTLE_MS;
    pointerClick(choices(container)[0]!);
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("does not hold a click back for scrolling the person did", async () => {
    const { container, onResolve } = render(mail());
    const article = container.querySelector("article")!;
    let top = 300;
    article.getBoundingClientRect = () => ({ top }) as DOMRect;
    now += SETTLE_MS;
    act(() => void window.dispatchEvent(new Event("scroll")));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 40))));
    act(() => void window.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 })));
    top = 260;
    now += 10;
    act(() => void window.dispatchEvent(new Event("scroll")));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 40))));
    pointerClick(choices(container)[0]!);
    expect(onResolve).toHaveBeenCalledTimes(1);
  });
});
