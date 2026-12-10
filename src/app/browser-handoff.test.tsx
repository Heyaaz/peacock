/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserHelpRequestView } from "../../shared/mesh-ipc";
import { BrowserHandoffBanner, BrowserHandoffCard } from "./browser-handoff";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request: BrowserHelpRequestView = {
  id: "r1",
  reason: "Sign in to GitHub",
  kind: "sign-in",
  url: "https://github.com/login",
  title: "Sign in to GitHub",
  requestedAt: "2026-12-10T00:00:00.000Z",
  state: "pending",
};

describe("the browser handoff card", () => {
  let root: Root | undefined;
  let host: HTMLDivElement;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  function render(element: ReturnType<typeof createElement>): HTMLDivElement {
    host = document.createElement("div");
    root = createRoot(host);
    act(() => root!.render(element));
    return host;
  }

  const handlers = () => ({ onTake: vi.fn(), onDecline: vi.fn(), onHandBack: vi.fn(), onDismissResult: vi.fn() });
  const button = (name: string): HTMLButtonElement =>
    [...host.querySelectorAll("button")].find((each) => each.textContent?.includes(name))!;

  it("shows what the agent asked, on which page, and what taking over does not stop", () => {
    const on = handlers();
    render(createElement(BrowserHandoffCard, { control: "help_requested", request, showResult: false, ...on }));
    expect(host.textContent).toContain("“Sign in to GitHub”");
    expect(host.textContent).toContain("github.com");
    expect(host.textContent).toContain("로그인");
    expect(host.textContent).toContain("페이지에 입력을 시작하면 자동으로 내가 제어하는 상태로 바뀌어");
    expect(host.textContent).toContain("미리 심은 스크립트");
    act(() => button("제어하기").click());
    act(() => button("거절").click());
    expect(on.onTake).toHaveBeenCalledOnce();
    expect(on.onDecline).toHaveBeenCalledOnce();
  });

  it("says the person has control until they hand it back, asked or not", () => {
    const on = handlers();
    render(
      createElement(BrowserHandoffCard, {
        control: "human_control",
        request: { ...request, state: "human_control" },
        showResult: false,
        ...on,
      }),
    );
    expect(host.textContent).toContain("지금 내가 제어 중");
    expect(host.textContent).toContain("요청: Sign in to GitHub");
    act(() => button("돌려주기").click());
    expect(on.onHandBack).toHaveBeenCalledOnce();
  });

  it("folds an ended request into one line that can be closed, and then shows nothing", () => {
    const ended = { ...request, state: "ended" as const, outcome: "handed-back" as const };
    const on = handlers();
    render(createElement(BrowserHandoffCard, { control: "agent", request: ended, showResult: true, ...on }));
    expect(host.textContent).toBe("요청: Sign in to GitHub · 제어 후 돌려줌");
    act(() => host.querySelector<HTMLButtonElement>(".browser-handoff__dismiss")!.click());
    expect(on.onDismissResult).toHaveBeenCalledOnce();
    act(() =>
      root!.render(createElement(BrowserHandoffCard, { control: "agent", request: ended, showResult: false, ...handlers() })),
    );
    expect(host.textContent).toBe("");
  });

  it("offers the hand-back in the banner only while the person has control", () => {
    const onOpen = vi.fn();
    render(createElement(BrowserHandoffBanner, { kind: "help", onOpen, onHandBack: vi.fn() }));
    expect(host.querySelectorAll("button")).toHaveLength(1);
    act(() => button("열기").click());
    expect(onOpen).toHaveBeenCalledOnce();
    act(() => root!.render(createElement(BrowserHandoffBanner, { kind: "human", onOpen, onHandBack: vi.fn() })));
    expect(host.querySelectorAll("button")).toHaveLength(2);
  });
});
