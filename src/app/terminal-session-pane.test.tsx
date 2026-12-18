/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { PanelLauncher } from "./panel-launcher";
import { TerminalSessionPane, clearRememberedSplits } from "./terminal-session-pane";

const lifecycle = vi.hoisted(() => ({ mounted: [] as string[], unmounted: [] as string[] }));

vi.mock("./terminal-view", () => ({
  TerminalView: ({ session, cwd }: { session?: string; cwd: string }) => {
    useEffect(() => {
      const name = session ?? "secondary";
      lifecycle.mounted.push(name);
      return () => {
        lifecycle.unmounted.push(name);
      };
    }, [session]);
    return createElement("div", { className: "terminal-pane", "data-session": session, "data-cwd": cwd });
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  lifecycle.mounted.length = 0;
  lifecycle.unmounted.length = 0;
  clearRememberedSplits();
  window.localStorage.clear();
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const row = (extra: Partial<AgentSession> = {}): AgentSession => ({
  id: "terminal-1",
  title: "리뷰",
  subtitle: "Claude Code · repo",
  workspace: "/work/repo",
  runtime: "herdr",
  agentKind: "claude",
  status: "idle",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#56d4dd",
  ownership: "gajae",
  attachment: "attached",
  ...extra,
});

const git = (branch: string): GitStatusSnapshot => ({ workspace: "/work/repo", branch, ahead: 0, behind: 0, files: [] });

async function render(props: Partial<Parameters<typeof TerminalSessionPane>[0]> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(TerminalSessionPane, { session: row(), ...props }));
  });
  return container;
}

const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>("[data-panel-toggle]");

describe("TerminalSessionPane", () => {
  it("is a title, a folder and the terminal, with no panel button, for a session that has no panel to open", async () => {
    const container = await render({ session: row({ agentKind: "shell", subtitle: "repo" }) });
    expect(container.querySelector('[data-surface="terminal"]')).not.toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("리뷰");
    expect(container.querySelector(".terminal-pane")?.getAttribute("data-session")).toBe("terminal-1");
    expect(toggle(container)).toBeNull();
    expect(container.querySelector(".chat-header__actions")).toBeNull();
  });

  it("shows the folder the agent works in and that folder's branch instead of the workspace's", async () => {
    const container = await render({
      session: row({ currentDirectory: { path: "/work/repo/app-297", branch: "feat/297" } }),
      git: git("main"),
    });
    const chips = [...container.querySelectorAll(".chat-branch")].map((chip) => chip.textContent);
    expect(chips).toEqual(["Claude Code · repo", "app-297", "feat/297"]);
  });

  it("shows the agent's own mark in the header", async () => {
    const container = await render({ session: row({ agentKind: "claude" }) });
    expect(container.querySelector('.header-avatar [data-agent="claude"]')).not.toBeNull();
  });

  it("has one panel button for the panels, which asks the shell to open or close them", async () => {
    const onTogglePanels = vi.fn();
    const container = await render({ onTogglePanels });
    const button = toggle(container)!;
    expect(button.getAttribute("aria-label")).toBe("패널 열기·닫기");
    expect(button.getAttribute("title")).toBe("패널 열기·닫기");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.classList.contains("is-active")).toBe(false);
    expect(container.querySelectorAll(".chat-header__actions button")).toHaveLength(1);
    await act(async () => button.click());
    expect(onTogglePanels).toHaveBeenCalledTimes(1);
  });

  it("is pressed while a panel or the list of panels is open", async () => {
    const container = await render({ onTogglePanels: () => undefined, panelsOpen: true });
    expect(toggle(container)!.getAttribute("aria-pressed")).toBe("true");
    expect(toggle(container)!.classList.contains("is-active")).toBe(true);
  });

  it("no longer has a button of its own for the browser, the files or the changed files", async () => {
    const container = await render({ changedFiles: true, onTogglePanels: () => undefined, panelsOpen: true });
    for (const title of ["내장 브라우저 패널", "파일 탐색기", "변경 파일 보기"]) {
      expect(container.querySelector(`[title="${title}"]`)).toBeNull();
      expect(container.querySelector(`[aria-label="${title}"]`)).toBeNull();
    }
  });

  it("keeps the split buttons, with the panel button after them", async () => {
    const container = await render({ splitEnabled: true, onTogglePanels: () => undefined });
    expect([...container.querySelectorAll(".chat-header__actions button")].map((button) => button.getAttribute("aria-label"))).toEqual([
      "좌우 터미널 분할",
      "상하 터미널 분할",
      "패널 열기·닫기",
    ]);
  });

  it("opens the panel beside the terminal, in the same body, while the panel is open", async () => {
    const panel = createElement("aside", { className: "diff-panel" }, "panel");
    const closed = await render({ changedFiles: true, onTogglePanels: () => undefined, panel });
    expect(closed.querySelector(".diff-panel")).toBeNull();
    expect(toggle(closed)!.getAttribute("aria-pressed")).toBe("false");
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    const open = await render({ changedFiles: true, diffOpen: true, panelsOpen: true, onTogglePanels: () => undefined, panel });
    expect(toggle(open)!.getAttribute("aria-pressed")).toBe("true");
    const body = open.querySelector(".workspace-body")!;
    expect([...body.children].map((child) => child.className)).toEqual([
      "terminal-split-container terminal-split-container--none",
      "diff-panel",
    ]);
    expect(body.querySelector(".terminal-split-pane > .terminal-pane")).not.toBeNull();
  });

  it("draws the notices it is given inside the terminals' box, and not beside it, where a panel could cover them", async () => {
    const toasts = createElement("div", { className: "app-toasts app-toasts--pane" }, "알림");
    const panel = createElement("aside", { className: "diff-panel" });
    const container = await render({ toasts, changedFiles: true, diffOpen: true, panel, onTogglePanels: () => undefined });
    const box = container.querySelector(".terminal-split-container")!;
    expect(box.querySelector(":scope > .app-toasts--pane")?.textContent).toBe("알림");
    const body = container.querySelector(".workspace-body")!;
    expect([...body.children].map((child) => child.className)).toEqual([
      "terminal-split-container terminal-split-container--none",
      "diff-panel",
    ]);
  });

  it("keeps the first terminal where it is when notices come and go", async () => {
    const toasts = createElement("div", { className: "app-toasts" }, "알림");
    const container = await render({});
    const first = container.querySelector(".terminal-split-pane")!;
    await act(async () => {
      root!.render(createElement(TerminalSessionPane, { session: row(), toasts }));
    });
    expect(container.querySelector(".terminal-split-pane")).toBe(first);
    expect(lifecycle.unmounted).toEqual([]);
  });

  it("shows no panel for a session that offers none, even when one is open for the window", async () => {
    const container = await render({ changedFiles: false, diffOpen: true, panel: createElement("aside", { className: "diff-panel" }) });
    expect(container.querySelector(".diff-panel")).toBeNull();
  });

  it("draws the list of panels beside the terminal, in the same body, and opens what is chosen in it", async () => {
    const onOpenBrowser = vi.fn();
    const onOpenFiles = vi.fn();
    const onOpenDiff = vi.fn();
    const list = createElement(PanelLauncher, { onOpenBrowser, onOpenFiles, onOpenDiff, onClose: () => undefined });
    const container = await render({ changedFiles: true, panelsOpen: true, onTogglePanels: () => undefined, extraPanel: list });
    const body = container.querySelector(".workspace-body")!;
    expect([...body.children].map((child) => child.className)).toEqual([
      "terminal-split-container terminal-split-container--none",
      "panel-launcher",
    ]);
    expect([...body.querySelectorAll<HTMLElement>("[data-launcher-item]")].map((item) => item.dataset.launcherItem)).toEqual([
      "browser",
      "files",
      "diff",
    ]);
    await act(async () => body.querySelector<HTMLButtonElement>('[data-launcher-item="files"]')!.click());
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    expect(onOpenBrowser).not.toHaveBeenCalled();
    expect(onOpenDiff).not.toHaveBeenCalled();
  });

  it("names the folder's branch in the header, or the worktree's until it is read", async () => {
    const read = await render({ git: git("main"), changedFiles: true });
    expect(read.textContent).toContain("main");
    expect(read.querySelector(".chat-branch[title*='Git']")?.textContent).toBe("main");
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    const worktree = { sourceWorkspace: "/work/repo", path: "/work/repo.gajae-worktrees/a", branch: "peacock/a", managed: true as const };
    const waiting = await render({ session: row({ worktree }), git: null, changedFiles: true });
    expect(waiting.querySelector(".chat-branch[title*='Git']")?.textContent).toBe("peacock/a");
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    const none = await render({ git: git("") });
    expect(none.querySelector(".chat-branch[title*='Git']")).toBeNull();
  });

  it("is in English when English is selected", async () => {
    setLanguageMode("en");
    const container = await render({ changedFiles: true, onTogglePanels: () => undefined, git: git("main") });
    expect(container.querySelector('button[title="Open or close panels"]')).not.toBeNull();
    expect(container.querySelector(".chat-branch[title*='Git branch in']")).not.toBeNull();
  });

  describe("splitting the terminal", () => {
    const splitButton = (container: HTMLElement, label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    it("keeps the first terminal mounted, in the same place, while a second one opens and closes", async () => {
      const container = await render({ splitEnabled: true });
      const first = container.querySelector(".terminal-pane")!;
      expect(lifecycle.mounted).toEqual(["terminal-1"]);

      await act(async () => splitButton(container, "좌우 터미널 분할").click());
      expect(container.querySelector(".terminal-split-container--horizontal")).not.toBeNull();
      expect(container.querySelectorAll(".terminal-pane")).toHaveLength(2);
      expect(container.querySelector(".terminal-pane")).toBe(first);
      expect(lifecycle.mounted).toEqual(["terminal-1", "secondary"]);

      await act(async () => splitButton(container, "상하 터미널 분할").click());
      expect(container.querySelector(".terminal-split-container--vertical")).not.toBeNull();
      expect(container.querySelector(".terminal-pane")).toBe(first);

      await act(async () => splitButton(container, "분할 닫기").click());
      expect(container.querySelector(".terminal-split-container--none")).not.toBeNull();
      expect(container.querySelectorAll(".terminal-pane")).toHaveLength(1);
      expect(container.querySelector(".terminal-pane")).toBe(first);
      expect(container.querySelector(".terminal-split-pane--secondary")).toBeNull();

      expect(lifecycle.mounted).toEqual(["terminal-1", "secondary"]);
      expect(lifecycle.unmounted).toEqual(["secondary"]);
    });

    it("shows the second terminal's header only while it is open", async () => {
      const container = await render({ splitEnabled: true });
      expect(container.querySelector(".terminal-split-pane__bar")).toBeNull();
      await act(async () => splitButton(container, "상하 터미널 분할").click());
      expect(container.querySelector(".terminal-split-pane--secondary .terminal-split-pane__bar")).not.toBeNull();
    });

    it("renders a keyboard/mouse resizer and remembers each session's split across switches", async () => {
      const container = await render({ splitEnabled: true });
      await act(async () => splitButton(container, "좌우 터미널 분할").click());
      const resizer = container.querySelector<HTMLDivElement>(".terminal-split-resizer")!;
      expect(resizer).not.toBeNull();
      expect(resizer.getAttribute("aria-valuenow")).toBe("50");

      await act(async () => {
        resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(resizer.getAttribute("aria-valuenow")).toBe("55");

      await act(async () => {
        resizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      expect(resizer.getAttribute("aria-valuenow")).toBe("50");

      await act(async () => {
        root!.render(createElement(TerminalSessionPane, { session: row({ id: "terminal-2" }), splitEnabled: true }));
      });
      expect(container.querySelector(".terminal-split-container--none")).not.toBeNull();

      await act(async () => {
        root!.render(createElement(TerminalSessionPane, { session: row({ id: "terminal-1" }), splitEnabled: true }));
      });
      expect(container.querySelector(".terminal-split-container--horizontal")).not.toBeNull();
    });
  });
});
