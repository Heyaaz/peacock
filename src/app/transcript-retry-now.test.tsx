/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";

const progress = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));

vi.mock("./gajae-progress", () => ({
  GajaeProgressRow: (props: Record<string, unknown>) => {
    progress.props.push(props);
    return null;
  },
}));

import { Transcript } from "./transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const items: TranscriptItem[] = [
  { id: "u1", sessionId: "s-1", kind: "message", role: "user", content: "고쳐 줘", createdAt: "now" },
];
const retry = { attempt: 2, maxAttempts: 5, retryAt: Date.now() + 30_000, error: "rate limited" };

describe("retrying a failed model call at once", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    progress.props = [];
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(600);
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function render(extra: Record<string, unknown>): void {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items,
          turnSession: { status: "running", retrying: true },
          retry,
          onControlRetry: () => undefined,
          onResolveTool: () => undefined,
          ...extra,
        }) as ReactNode,
      );
    });
  }

  it("keeps offering it when the session says nothing about it", () => {
    render({});
    expect(progress.props.at(-1)).toMatchObject({ retry, retryNow: true });
  });

  it("withholds it from a runtime that cannot retry at once", () => {
    render({ retryNow: false });
    expect(progress.props.at(-1)).toMatchObject({ retry, retryNow: false });
  });
});
