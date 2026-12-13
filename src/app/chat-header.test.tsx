/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../backend/types";
import { ChatHeader } from "./chat-header";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function session(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "s1",
    title: "리뷰 세션",
    subtitle: "gajae-bot",
    workspace: "/tmp/gajae-bot",
    runtime: "gjc",
    status: "idle",
    updatedAt: "10:00",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

async function mount(props: Partial<Parameters<typeof ChatHeader>[0]> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const handlers = {
    setSurface: vi.fn(),
    setTerminalMounted: vi.fn(),
    changeToolViewMode: vi.fn(),
  };
  await act(async () => {
    root!.render(
      createElement(ChatHeader, {
        selectedSession: session(),
        selectedGit: null,
        surface: "chat",
        toolViewMode: "reasoning",
        ...handlers,
        ...props,
      }),
    );
  });
  return handlers;
}

const toggle = () => host.querySelector<HTMLButtonElement>("[data-panel-toggle]");
const actionButtons = () => [...host.querySelectorAll<HTMLButtonElement>(".chat-header__actions button")];

describe("conversation display mode", () => {
  it("labels the per-conversation control and reports its selection", async () => {
    const handlers = await mount({ toolViewMode: "reader" });
    expect(host.querySelector(".tool-view-mode-label")?.textContent).toBe("대화 표시");
    const trigger = host.querySelector<HTMLButtonElement>(
      '.tool-view-mode-toggle .dropdown-trigger',
    )!;
    expect(trigger.textContent).toContain("리더");
    await act(async () => trigger.click());
    const option = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (button) => button.textContent?.includes("상세"),
    )!;
    await act(async () => option.click());
    expect(handlers.changeToolViewMode).toHaveBeenCalledWith("detailed");
  });
});

describe("the panel button", () => {
  it("is the one control the header has for every panel", async () => {
    await mount({ onTogglePanels: vi.fn() });
    const button = toggle()!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("패널 열기·닫기");
    expect(button.getAttribute("title")).toBe("패널 열기·닫기");
    expect(button.querySelector("svg")).not.toBeNull();
    // chat, terminal, the display mode menu, and this one, last: no other icon button is left
    const buttons = actionButtons();
    expect(buttons).toHaveLength(4);
    expect(buttons.slice(0, 2).map((node) => node.textContent)).toEqual(["채팅", "터미널"]);
    expect(buttons.at(-1)).toBe(button);
  });

  it("is not pressed while no panel is open, and is pressed while one is", async () => {
    await mount({ onTogglePanels: vi.fn() });
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
    expect(toggle()!.classList.contains("is-active")).toBe(false);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount({ onTogglePanels: vi.fn(), panelsOpen: true });
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");
    expect(toggle()!.classList.contains("is-active")).toBe(true);
  });

  it("asks the shell to open or close the panels when it is pressed", async () => {
    const onTogglePanels = vi.fn();
    await mount({ onTogglePanels });
    await act(async () => toggle()!.click());
    expect(onTogglePanels).toHaveBeenCalledTimes(1);
  });

  it("is left out where the session has no panel to open", async () => {
    await mount();
    expect(toggle()).toBeNull();
  });

  it("no longer carries a button for any single panel, the tree or the hand-off", async () => {
    await mount({ onTogglePanels: vi.fn(), panelsOpen: true });
    for (const title of [
      "내장 브라우저 패널",
      "파일 탐색기",
      "변경 파일 보기",
      "세션 정보",
      "서브에이전트",
      "대화 트리",
      "다른 에이전트로 이어가기",
    ])
      expect(host.querySelector(`[title="${title}"]`)).toBeNull();
    expect(host.querySelector('[title^="사이드 채팅"]')).toBeNull();
    // these marks live on the list's entries now (panel-launcher.tsx)
    expect(host.querySelector("[data-handoff]")).toBeNull();
    expect(host.querySelector("[data-session-info]")).toBeNull();
  });
});

describe("the rest of the header", () => {
  it("shows who the session is: its title, status and branch", async () => {
    await mount({ selectedGit: { workspace: "/tmp/gajae-bot", branch: "feat/side-panel-launcher" } as never });
    expect(host.querySelector(".chat-identity strong")?.textContent).toBe("리뷰 세션");
    expect(host.querySelector(".presence-inline")).not.toBeNull();
    expect(host.querySelector(".chat-branch")?.textContent).toBe("feat/side-panel-launcher");
  });

  it("shows the session agent's own mark", async () => {
    await mount({ selectedSession: session({ agentKind: "gjc" }) });
    expect(host.querySelector('.header-avatar [data-agent="gjc"]')).not.toBeNull();
  });

  it("switches between the chat and the terminal, and keeps the display mode menu", async () => {
    const { setSurface, setTerminalMounted } = await mount({ onTogglePanels: vi.fn() });
    const [chat, terminal] = [...host.querySelectorAll<HTMLButtonElement>(".surface-mode-toggle button")];
    expect(chat?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => terminal!.click());
    expect(setTerminalMounted).toHaveBeenCalledWith(true);
    expect(setSurface).toHaveBeenCalledWith("terminal");
    await act(async () => chat!.click());
    expect(setSurface).toHaveBeenCalledWith("chat");
    expect(host.querySelector('.tool-view-mode-toggle [aria-label="대화 표시 방식"]')).not.toBeNull();
  });

  it("offers the reader density beside the existing ones, and reports the choice", async () => {
    const { changeToolViewMode } = await mount({
      toolViewMode: "reader",
      onTogglePanels: vi.fn(),
    });
    const trigger = host.querySelector<HTMLButtonElement>(
      '.tool-view-mode-toggle [aria-label="대화 표시 방식"]',
    )!;
    expect(trigger.textContent).toContain("리더");
    await act(async () => trigger.click());
    const options = [
      ...host.querySelectorAll<HTMLButtonElement>('.dropdown-menu [role="option"]'),
    ];
    expect(options.map((option) => option.querySelector("span")?.textContent)).toEqual([
      "리더한 줄 도구 행",
      "요약도구 요약",
      "기본도구 카드",
      "상세추론까지 펼침",
    ]);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    await act(async () => options[3]!.click());
    expect(changeToolViewMode).toHaveBeenCalledWith("detailed");
  });

  it("leaves a terminal agent's own terminal mounted by itself, and has no switch where there is one screen", async () => {
    const { setTerminalMounted } = await mount({ terminalAgent: true, onTogglePanels: vi.fn() });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-terminal-toggle]")!.click());
    expect(setTerminalMounted).not.toHaveBeenCalled();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount({ surfaceToggle: false, onTogglePanels: vi.fn() });
    expect(host.querySelector(".surface-mode-toggle")).toBeNull();
    expect(toggle()).not.toBeNull();
  });
});
