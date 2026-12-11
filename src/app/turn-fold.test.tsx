/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolViewMode, TranscriptItem } from "../backend/types";
import {
  foldTranscriptBlocks,
  lastTurnSettled,
  turnFoldContaining,
  turnFolds,
} from "../transcript-utils";
import { Transcript } from "./transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (id: string, createdAt = "10:00"): TranscriptItem => ({
  id, sessionId: "s-1", kind: "message", role: "user", content: `ask ${id}`, createdAt,
});
const answer = (id: string, createdAt = "10:00", streaming = false): TranscriptItem => ({
  id, sessionId: "s-1", kind: "message", role: "assistant", content: `answer ${id}`, createdAt, streaming,
});
const tool = (
  id: string,
  status: "completed" | "failed" | "denied" | "approval-required" = "completed",
): TranscriptItem => ({
  id, sessionId: "s-1", kind: "tool", name: "bash", description: `run ${id}`, status, createdAt: "10:01",
});
const question = (
  id: string,
  status: "pending" | "answered" | "rejected" | "closed",
  answerable = true,
): TranscriptItem => ({
  id, sessionId: "s-1", kind: "question", question: "계속할까요?", options: [], multi: false, status,
  createdAt: "10:01", answerable, tag: "pending", expectedSessionId: "s-1",
});
const thought = (id: string): TranscriptItem => ({
  id, sessionId: "s-1", kind: "thought", content: `thinking ${id}`, createdAt: "10:01", streaming: false,
});

describe("turnFolds", () => {
  it("folds what lies between the prompt and the last answer, with its minutes and failures", () => {
    const items = [
      user("u1", "10:00"), thought("r1"), tool("t1"), answer("a0", "10:02"), tool("t2", "failed"), answer("a1", "10:07"),
    ];
    expect(turnFolds(items, true)).toEqual([
      { id: "u1", start: 1, end: 5, minutes: 7, failedCount: 1, deniedCount: 0 },
    ]);
  });

  it("counts a refused call apart from a failed one", () => {
    // Both used to be one failure count, so a call the person turned down read as a breakage in the row.
    const items = [
      user("u1", "10:00"), tool("t1", "failed"), tool("t2", "denied"), tool("t3", "denied"), answer("a1", "10:04"),
    ];
    expect(turnFolds(items, true)[0]).toMatchObject({ failedCount: 1, deniedCount: 2 });
    expect(turnFolds([user("u1"), tool("t1", "denied"), answer("a1")], true)[0]).toMatchObject({
      failedCount: 0,
      deniedCount: 1,
    });
  });

  it("leaves the newest turn open until it has settled", () => {
    const items = [user("u1"), tool("t1"), answer("a1"), user("u2"), tool("t2"), answer("a2")];
    expect(turnFolds(items, false).map((fold) => fold.id)).toEqual(["u1"]);
    expect(turnFolds(items, true).map((fold) => fold.id)).toEqual(["u1", "u2"]);
  });

  it("keeps turns open with no answer, a streaming answer, nothing to fold, or a waiting approval", () => {
    expect(turnFolds([user("u1"), tool("t1")], true)).toEqual([]);
    expect(turnFolds([user("u1"), tool("t1"), answer("a1", "10:00", true)], true)).toEqual([]);
    expect(turnFolds([user("u1"), answer("a1")], true)).toEqual([]);
    expect(turnFolds([user("u1"), tool("t1", "approval-required"), answer("a1")], true)).toEqual([]);
  });

  it("keeps a turn open while a question waits for the person, and folds it once answered", () => {
    const open = (status: "pending" | "rejected") =>
      turnFolds([user("u1"), tool("t1"), question("q1", status), answer("a1")], true);
    expect(open("pending")).toEqual([]);
    expect(open("rejected")).toEqual([]);
    for (const status of ["answered", "closed"] as const)
      expect(turnFolds([user("u1"), tool("t1"), question("q1", status), answer("a1")], true)).toHaveLength(1);
    // A diagnostic row nobody can answer is not waiting on anyone.
    expect(turnFolds([user("u1"), tool("t1"), question("q1", "pending", false), answer("a1")], true)).toHaveLength(1);
  });

  it("never folds a turn that is still running, whatever it has said so far", () => {
    const items = [
      user("u0"), tool("t0"), answer("a0"),
      user("u1"), tool("t1"), answer("a1-interim"), tool("t2"),
    ];
    expect(turnFolds(items, false).map((fold) => fold.id)).toEqual(["u0"]);
    expect(turnFolds([...items.slice(0, 6)], false).map((fold) => fold.id)).toEqual(["u0"]);
  });

  it("keeps the replies that run into the final answer out of the fold", () => {
    // A table the model wrote in one reply and a closing line in the next are one answer.
    const items = [user("u1", "10:00"), tool("t1"), answer("a0", "10:02"), answer("a1", "10:05")];
    expect(turnFolds(items, true)).toEqual([
      { id: "u1", start: 1, end: 2, minutes: 5, failedCount: 0, deniedCount: 0 },
    ]);
    // A step between two replies makes the earlier one words on the way, which fold.
    const withStep = [user("u1"), tool("t1"), answer("a0"), tool("t2"), answer("a1")];
    expect(turnFolds(withStep, true)[0]).toMatchObject({ start: 1, end: 4 });
    // A thought between replies stays beside them; one ahead of the first reply is work.
    const thinking = [user("u1"), thought("r0"), tool("t1"), answer("a0"), thought("r1"), answer("a1")];
    expect(turnFolds(thinking, true)[0]).toMatchObject({ start: 1, end: 3 });
    // Replies and nothing before them have no work to fold.
    expect(turnFolds([user("u1"), answer("a0"), answer("a1")], true)).toEqual([]);
  });

  it("sums the usage of the calls the turn folded, including its answer", () => {
    const items = [
      user("u1"),
      { ...tool("t1"), usage: { tokens: 1_000, costUsd: 0.01 } },
      { ...tool("t2"), usage: { tokens: 300 } },
      { ...answer("a1"), usage: { tokens: 500, costUsd: 0.02 } },
    ];
    expect(turnFolds(items, true)[0]).toMatchObject({ tokens: 1_800, costUsd: 0.03 });
  });

  it("leaves usage out when the runtime recorded none", () => {
    const fold = turnFolds([user("u1"), tool("t1"), answer("a1")], true)[0]!;
    expect(fold.tokens).toBeUndefined();
    expect(fold.costUsd).toBeUndefined();
  });

  it("counts minutes across midnight and gives up on a label it cannot read", () => {
    expect(turnFolds([user("u1", "23:58"), tool("t1"), answer("a1", "00:03")], true)[0]?.minutes).toBe(5);
    expect(turnFolds([user("u1", "now"), tool("t1"), answer("a1", "10:03")], true)[0]?.minutes).toBeNull();
    expect(turnFolds(
      [user("u1", "2026-11-01T10:00:00Z"), tool("t1"), answer("a1", "2026-11-01T10:02:30Z")], true,
    )[0]?.minutes).toBe(2);
  });
});

describe("foldTranscriptBlocks", () => {
  const items = [user("u1"), tool("t1"), tool("t2"), answer("a1"), user("u2")];
  const folds = turnFolds(items, true);

  it("shows a closed fold as one row in place of its items", () => {
    expect(foldTranscriptBlocks(items, folds, new Set()).map((block) => block.id)).toEqual([
      "u1", "fold-u1", "a1", "u2",
    ]);
  });

  it("follows an open fold with its own blocks", () => {
    expect(foldTranscriptBlocks(items, folds, new Set(["u1"])).map((block) => block.id)).toEqual([
      "u1", "fold-u1", "tools-t1", "a1", "u2",
    ]);
  });

  it("finds the fold an item is inside", () => {
    expect(turnFoldContaining(items, folds, "t2")?.id).toBe("u1");
    expect(turnFoldContaining(items, folds, "a1")).toBeUndefined();
  });
});

describe("lastTurnSettled", () => {
  it("is false while the session runs and true once it is idle or failed", () => {
    const items = [user("u1"), answer("a1")];
    expect(lastTurnSettled(items, { status: "running" })).toBe(false);
    expect(lastTurnSettled(items, { status: "idle" })).toBe(true);
    expect(lastTurnSettled(items, { status: "failed" })).toBe(true);
  });
});

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("Transcript turn folds", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(2_000);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function render(items: TranscriptItem[], toolViewMode: ToolViewMode = "reasoning") {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items,
          toolViewMode,
          turnSession: { status: "idle" },
          onResolveTool: () => undefined,
        }) as ReactNode,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    return host;
  }

  const items = [user("u1", "10:00"), tool("t1"), tool("t2", "failed"), answer("a1", "10:04")];

  it("shows the prompt, one work line, and the answer, and opens the work on a click", async () => {
    const view = await render(items);
    const toggle = view.querySelector<HTMLButtonElement>(".turn-fold button")!;
    expect(toggle.textContent).toBe("4분 동안 작업함실패 1개");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.textContent).toContain("ask u1");
    expect(view.textContent).toContain("answer a1");
    expect(view.textContent).not.toContain("run t1");

    await act(async () => toggle.click());
    expect(view.querySelector(".turn-fold button")!.getAttribute("aria-expanded")).toBe("true");
    expect(view.textContent).toContain("run t1");
  });

  it("names a refused call as a refusal in its own, calmer part of the row, not as a failure", async () => {
    const view = await render([user("u1", "10:00"), tool("t1", "denied"), tool("t2", "denied"), answer("a1", "10:04")]);
    expect(view.querySelector(".turn-fold-failed")).toBeNull();
    expect(view.querySelector(".turn-fold-denied")?.textContent).toBe("거절 2개");
    expect(view.querySelector(".turn-fold button")?.textContent).not.toContain("실패");
    // Both, side by side, when a turn had both.
    await act(async () => root?.unmount());
    host?.remove();
    const both = await render([
      user("u1", "10:00"), tool("t1", "failed"), tool("t2", "denied"), answer("a1", "10:04"),
    ]);
    expect(both.querySelector(".turn-fold-failed")?.textContent).toBe("실패 1개");
    expect(both.querySelector(".turn-fold-denied")?.textContent).toBe("거절 1개");
  });

  it("leaves every reply that ends the turn in view beside the closed fold", async () => {
    const table = { ...answer("a0", "10:02"), content: "| 이름 | 값 |\n| --- | --- |\n| x | 1 |" };
    const view = await render([user("u1", "10:00"), tool("t1"), table, answer("a1", "10:04")]);
    expect(view.querySelector(".turn-fold button")!.getAttribute("aria-expanded")).toBe("false");
    expect(view.querySelector("table")).not.toBeNull();
    expect(view.textContent).toContain("answer a1");
    expect(view.textContent).not.toContain("run t1");
  });

  it("names the tokens and cost under the fold line when the runtime recorded them", async () => {
    const view = await render([
      user("u1", "10:00"),
      { ...tool("t1"), usage: { tokens: 1_500 } },
      { ...answer("a1", "10:04"), usage: { tokens: 500, costUsd: 0.03 } },
    ]);
    expect(view.querySelector(".turn-fold-usage")?.textContent).toBe("2K tok · $0.030");
  });

  it("does not fold in the detailed view", async () => {
    const view = await render(items, "detailed");
    expect(view.querySelector(".turn-fold")).toBeNull();
    expect(view.textContent).toContain("run t1");
  });
});
