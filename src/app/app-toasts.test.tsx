/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguageMode } from "../i18n";
import { AppToasts } from "./app-toasts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => setLanguageMode("ko"));

const props = (overrides: Partial<Parameters<typeof AppToasts>[0]> = {}) => ({
  placement: "column" as const,
  error: "",
  notice: "",
  onDismissError: () => undefined,
  onDismissNotice: () => undefined,
  ...overrides,
});

describe("the notices along the bottom of the window", () => {
  it("draws nothing when there is nothing to say", () => {
    expect(renderToStaticMarkup(createElement(AppToasts, props()))).toBe("");
  });

  it("tells a screen reader about an error at once, and about an announcement when it can", () => {
    const error = renderToStaticMarkup(createElement(AppToasts, props({ error: "세션을 지우지 못했습니다" })));
    expect(error).toContain('role="alert"');
    expect(error).toContain("app-toast--error");
    expect(error).toContain("세션을 지우지 못했습니다");
    expect(error).not.toContain("status");

    const info = renderToStaticMarkup(createElement(AppToasts, props({ notice: "설정은 Peacock 데스크톱 앱에서 열 수 있습니다." })));
    expect(info).toContain('role="status"');
    expect(info).toContain("app-toast--info");
    expect(info).not.toContain('role="alert"');
  });

  it("draws an error over the announcement, each with its own button", () => {
    const markup = renderToStaticMarkup(createElement(AppToasts, props({ error: "실패", notice: "안내" })));
    expect(markup.indexOf("app-toast--error")).toBeLessThan(markup.indexOf("app-toast--info"));
    expect(markup.split("app-toast__close").length - 1).toBe(2);
  });

  it("labels the button that closes a notice", () => {
    const markup = renderToStaticMarkup(createElement(AppToasts, props({ error: "실패" })));
    const button = markup.match(/<button[^>]*app-toast__close[^>]*>/u)?.[0];
    expect(button).toContain('aria-label="이 알림 닫기"');
    expect(button).toContain('title="이 알림 닫기"');
    // the icon is the picture of the label, not a second name for it
    expect(markup).toMatch(/<svg[^>]*aria-hidden="true"/u);
  });

  it("labels it in English when English is selected", () => {
    setLanguageMode("en");
    const markup = renderToStaticMarkup(createElement(AppToasts, props({ notice: "안내" })));
    expect(markup).toContain('aria-label="Dismiss this notice"');
  });

  it("names where it is drawn, so the stylesheet can place it against that column", () => {
    for (const placement of ["composer", "pane", "inline", "column"] as const) {
      const markup = renderToStaticMarkup(createElement(AppToasts, props({ placement, error: "실패" })));
      expect(markup).toContain(`class="app-toasts app-toasts--${placement}"`);
    }
  });

  it("has classes of its own, apart from the crash screen's", () => {
    const markup = renderToStaticMarkup(createElement(AppToasts, props({ error: "실패", notice: "안내" })));
    expect(markup).not.toContain("app-error");
    expect(markup).toContain("app-toasts");
  });
});

describe("closing a notice", () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
  });

  it("closes the one whose button was pressed, and only that one", async () => {
    const onDismissError = vi.fn();
    const onDismissNotice = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppToasts, props({ error: "실패", notice: "안내", onDismissError, onDismissNotice })));
    });
    const close = (kind: string) => host.querySelector<HTMLButtonElement>(`.app-toast--${kind} .app-toast__close`)!;
    await act(async () => close("info").click());
    expect(onDismissNotice).toHaveBeenCalledTimes(1);
    expect(onDismissError).not.toHaveBeenCalled();
    await act(async () => close("error").click());
    expect(onDismissError).toHaveBeenCalledTimes(1);
    expect(onDismissNotice).toHaveBeenCalledTimes(1);
  });
});
