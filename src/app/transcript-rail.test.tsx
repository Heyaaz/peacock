/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptRail } from "./transcript-rail";
import { TRANSCRIPT_RAIL_MIN_PANE_PX, type TranscriptTurn } from "./transcript-turns";

const TURNS: TranscriptTurn[] = [
  { id: "u1", blockIndex: 0, prompt: "첫 요청", reply: "첫 답의 앞부분" },
  { id: "u2", blockIndex: 3, prompt: "둘째 요청", reply: "" },
  { id: "u3", blockIndex: 6, prompt: "", reply: "셋째 답" },
];

describe("TranscriptRail", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  let paneWidth = TRANSCRIPT_RAIL_MIN_PANE_PX;

  beforeEach(() => {
    paneWidth = TRANSCRIPT_RAIL_MIN_PANE_PX;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  async function render(
    turns: TranscriptTurn[],
    activeId: string | null,
    onJump = vi.fn(),
  ): Promise<HTMLDivElement> {
    host = document.createElement("div");
    // The rail measures its parent as the pane.
    Object.defineProperty(host, "offsetWidth", { configurable: true, get: () => paneWidth });
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TranscriptRail, { turns, activeId, onJump }));
    });
    return host;
  }

  // React reads mouseenter off mouseover, so that is what a pointer coming in dispatches.
  async function hover(element: Element | undefined): Promise<void> {
    await act(async () => {
      element?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
  }

  const marks = () => [...(host?.querySelectorAll<HTMLButtonElement>(".transcript-rail__mark") ?? [])];

  it("draws a mark per turn once there are two or more", async () => {
    await render(TURNS, "u1");
    expect(host?.querySelector("nav")?.getAttribute("aria-label")).toBe("대화 턴");
    expect(marks()).toHaveLength(3);
  });

  it("draws nothing for one turn or none", async () => {
    await render(TURNS.slice(0, 1), "u1");
    expect(host?.querySelector(".transcript-rail")).toBeNull();
    act(() => root?.unmount());
    host?.remove();
    await render([], null);
    expect(host?.querySelector(".transcript-rail")).toBeNull();
  });

  it("marks the turn being read", async () => {
    await render(TURNS, "u2");
    expect(marks().map((mark) => mark.getAttribute("aria-current"))).toEqual([null, "true", null]);
  });

  it("is shown only where the pane has room", async () => {
    paneWidth = TRANSCRIPT_RAIL_MIN_PANE_PX - 1;
    await render(TURNS, "u1");
    expect(host?.querySelector(".transcript-rail")?.getAttribute("data-room")).toBe("false");
    act(() => root?.unmount());
    host?.remove();
    paneWidth = TRANSCRIPT_RAIL_MIN_PANE_PX;
    await render(TURNS, "u1");
    expect(host?.querySelector(".transcript-rail")?.getAttribute("data-room")).toBe("true");
  });

  it("names each mark by its request, with a stand-in for one that only had files", async () => {
    await render(TURNS, "u1");
    expect(marks().map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "요청 1: 첫 요청",
      "요청 2: 둘째 요청",
      "요청 3: 첨부 파일",
    ]);
  });

  it("goes to a turn when its mark is chosen", async () => {
    const onJump = vi.fn();
    await render(TURNS, "u1", onJump);
    await act(async () => marks()[1]?.click());
    expect(onJump).toHaveBeenCalledWith(TURNS[1]);
  });

  it("previews the request and the start of the answer on hover, and drops it on leave", async () => {
    await render(TURNS, "u1");
    expect(host?.querySelector("[role=tooltip]")).toBeNull();
    await hover(marks()[0]);
    const preview = host?.querySelector("[role=tooltip]");
    expect(preview?.querySelector(".transcript-rail__prompt")?.textContent).toBe("첫 요청");
    expect(preview?.querySelector(".transcript-rail__reply")?.textContent).toBe("첫 답의 앞부분");
    expect(marks()[0]?.getAttribute("aria-describedby")).toBe(preview?.id);

    await act(async () => {
      marks()[0]?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(host?.querySelector("[role=tooltip]")).toBeNull();
  });

  it("leaves out the answer line when there is no answer yet", async () => {
    await render(TURNS, "u1");
    await hover(marks()[1]);
    expect(host?.querySelector(".transcript-rail__prompt")?.textContent).toBe("둘째 요청");
    expect(host?.querySelector(".transcript-rail__reply")).toBeNull();
  });

  it("makes only the mark being read a tab stop, and moves focus along the rest with the arrow keys", async () => {
    await render(TURNS, "u2");
    expect(marks().map((mark) => mark.tabIndex)).toEqual([-1, 0, -1]);
    marks()[1]?.focus();
    await act(async () => {
      marks()[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(marks()[2]);
    await act(async () => {
      marks()[2]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(marks()[0]);
  });

  it("makes the newest mark the tab stop before any turn is being read", async () => {
    await render(TURNS, null);
    expect(marks().map((mark) => mark.tabIndex)).toEqual([-1, -1, 0]);
  });
});
