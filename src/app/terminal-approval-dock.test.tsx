/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { TerminalApprovalDock } from "./terminal-approval-dock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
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

  it("stays out of the way when codex waits on its own dialog", async () => {
    const { container } = await render(true, []);

    expect(container.childElementCount).toBe(0);
  });
});
