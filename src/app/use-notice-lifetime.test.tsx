/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTICE_LIFETIME_MS } from "./app-notices";
import { useNoticeLifetime } from "./use-notice-lifetime";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const shown: { notice: string; show: (message: string) => void } = { notice: "", show: () => undefined };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.useRealTimers();
});

/** What the shell does with an announcement: a state of its own, and a stable way to clear it. */
function Host({ onRender }: { onRender: (state: typeof shown) => void }) {
  const [notice, setNotice] = useState("");
  const clear = useCallback(() => setNotice(""), []);
  useNoticeLifetime(notice, clear);
  useEffect(() => onRender({ notice, show: setNotice }), [notice, onRender]);
  return null;
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Host, { onRender: (state) => void Object.assign(shown, state) }));
  });
}

const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

describe("an announcement", () => {
  it("goes by itself once its time is up, and not before", async () => {
    await mount();
    await act(async () => shown.show("설정은 Peacock 데스크톱 앱에서 열 수 있습니다."));
    expect(shown.notice).not.toBe("");
    await advance(NOTICE_LIFETIME_MS - 1);
    expect(shown.notice).not.toBe("");
    await advance(1);
    expect(shown.notice).toBe("");
  });

  it("starts its clock over when another one replaces it", async () => {
    await mount();
    await act(async () => shown.show("하나"));
    await advance(NOTICE_LIFETIME_MS - 500);
    await act(async () => shown.show("둘"));
    // the first one's time would have been up here; the second one has its own
    await advance(1_000);
    expect(shown.notice).toBe("둘");
    await advance(NOTICE_LIFETIME_MS);
    expect(shown.notice).toBe("");
  });

  it("sets no clock for nothing, and none is left running when it is closed early", async () => {
    await mount();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => shown.show("안내"));
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => shown.show(""));
    expect(vi.getTimerCount()).toBe(0);
  });
});
