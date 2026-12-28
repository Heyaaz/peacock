/**
 * @vitest-environment happy-dom
 */
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { TerminalApprovalDock } from "./terminal-approval-dock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

let hidden = false;
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

afterEach(() => {
  act(() => root?.unmount());
  hidden = false;
  vi.useRealTimers();
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const card: TranscriptItem = {
  id: "terminal-c:call-1",
  kind: "tool",
  sessionId: "terminal-c",
  name: "bash",
  description: "rm x",
  command: "rm x",
  status: "approval-required",
  permissionOptions: [
    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
    { optionId: "reject_once", kind: "reject_once", name: "Reject" },
  ],
  createdAt: "2026-12-28T00:00:00.000Z",
};

async function render(waiting: boolean, items: TranscriptItem[]) {
  const read = vi.fn(async () => items);
  const resolve = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(TerminalApprovalDock, { sessionId: "terminal-c", waiting, read, onResolveTool: resolve, agentName: "Codex" }),
    );
  });
  return { container, read, resolve };
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(read: () => Promise<TranscriptItem[]>) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  let commits = 0;
  const onRender = () => {
    commits += 1;
  };
  const resolve = vi.fn();
  const show = async (waiting: boolean, sessionId = "terminal-c") => {
    await act(async () => {
      root!.render(
        createElement(
          Profiler,
          { id: "dock", onRender },
          createElement(TerminalApprovalDock, { sessionId, waiting, read, onResolveTool: resolve }),
        ),
      );
    });
  };
  await show(true);
  return { container, show, commits: () => commits };
}

describe("TerminalApprovalDock", () => {
  it("shows the held approval and can hand it back to the terminal", async () => {
    const { container, resolve } = await render(true, [card]);

    expect(container.querySelector(".approval-dock")).not.toBeNull();
    expect(container.querySelector(".approval-dock-jump")).toBeNull();
    const defer = [...container.querySelectorAll("button")].find((button) => button.textContent === "터미널에서 답하기")!;
    await act(async () => {
      defer.click();
    });

    expect(resolve).toHaveBeenCalledWith("terminal-c:call-1", "defer");
  });

  it("reads nothing and shows nothing while the session is not waiting", async () => {
    const { container, read } = await render(false, [card]);

    expect(read).not.toHaveBeenCalled();
    expect(container.childElementCount).toBe(0);
  });

  it("does not render again while the pending approvals stay the same", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => [{ ...card }]);
    const { commits } = await mount(read);
    await tick(1000);
    const settled = commits();
    await tick(3000);

    expect(read.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(commits()).toBe(settled);
  });

  it("shows a changed approval on the next read", async () => {
    vi.useFakeTimers();
    let items: TranscriptItem[] = [card];
    const { container } = await mount(vi.fn(async () => items));
    items = [{ ...card, description: "rm y", command: "rm y" } as TranscriptItem];
    await tick(1000);

    expect(container.textContent).toContain("rm y");
  });

  it("keeps the approval on screen when a read fails", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => [card]);
    const { container } = await mount(read);
    read.mockRejectedValue(new Error("offline"));
    await tick(2000);

    expect(container.querySelector(".approval-dock")).not.toBeNull();
  });

  it("drops the approval when the session stops waiting or changes", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => [card]);
    const view = await mount(read);
    read.mockRejectedValue(new Error("offline"));
    await view.show(false);
    expect(view.container.childElementCount).toBe(0);
    await view.show(true);
    expect(view.container.childElementCount).toBe(0);
    read.mockResolvedValue([card]);
    await tick(1000);
    expect(view.container.childElementCount).toBe(1);
    read.mockRejectedValue(new Error("offline"));
    await view.show(true, "terminal-d");
    await view.show(true, "terminal-c");
    expect(view.container.childElementCount).toBe(0);
  });

  it("stops polling while hidden and reads at once when it comes back", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => [card]);
    await mount(read);
    hidden = true;
    await tick(1000);
    const paused = read.mock.calls.length;
    await tick(5000);
    expect(read).toHaveBeenCalledTimes(paused);

    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(read).toHaveBeenCalledTimes(paused + 1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(read).toHaveBeenCalledTimes(paused + 2);
    await tick(1000);
    expect(read).toHaveBeenCalledTimes(paused + 3);
  });

  it("stays out of the way when codex waits on its own dialog", async () => {
    const { container } = await render(true, []);

    expect(container.childElementCount).toBe(0);
  });
});
