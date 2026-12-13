/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import { GlobalSearchDialog, type SearchTarget } from "./dialogs";
import { filterSearchActions, type SearchAction } from "./search-actions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
});

const actions: SearchAction[] = [
  {
    id: "new-session",
    title: "새 세션",
    subtitle: "현재 워크스페이스에서 시작",
    keywords: "new session create",
    shortcut: "⌘T",
  },
  {
    id: "new-session:claude:terminal",
    title: "Claude Code 터미널 새 세션",
    subtitle: "에이전트를 골라 새 세션 열기",
    keywords: "claude terminal new session agent",
    agentKind: "claude",
    surface: "terminal",
  },
  {
    id: "settings",
    title: "설정 열기",
    subtitle: "에이전트·모델·권한 설정",
    keywords: "settings preferences",
  },
];

function Harness({
  initialQuery,
  actionList,
  onPick,
  onPickAction,
}: {
  initialQuery: string;
  actionList: SearchAction[];
  onPick: (target: SearchTarget) => void;
  onPickAction: (action: SearchAction) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  return createElement(GlobalSearchDialog, {
    query,
    onQueryChange: setQuery,
    onClose: () => undefined,
    onPick,
    actions: actionList,
    onPickAction,
  });
}

function rows(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(".global-search-results > button")];
}

async function render(
  initialQuery: string,
  onPick = vi.fn(),
  onPickAction = vi.fn(),
  actionList: SearchAction[] = actions,
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Harness, { initialQuery, actionList, onPick, onPickAction }));
  });
  return { onPick, onPickAction };
}

async function press(key: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(".global-search-dialog input")!;
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("filterSearchActions", () => {
  it("shows every action for an empty query", () => {
    expect(filterSearchActions(actions, "").map((action) => action.id)).toEqual(actions.map((action) => action.id));
  });

  it("matches every word against the title, subtitle and keywords", () => {
    expect(filterSearchActions(actions, "claude 터미널").map((action) => action.id))
      .toEqual(["new-session:claude:terminal"]);
    expect(filterSearchActions(actions, "settings").map((action) => action.id)).toEqual(["settings"]);
    expect(filterSearchActions(actions, "없는 명령")).toEqual([]);
  });
});

describe("GlobalSearchDialog actions", () => {
  it("lists actions for an empty query and runs the clicked one", async () => {
    const { onPick, onPickAction } = await render("");
    expect(rows().map((row) => row.querySelector("strong")?.textContent)).toEqual([
      "새 세션",
      "Claude Code 터미널 새 세션",
      "설정 열기",
    ]);
    await act(async () => rows()[2]!.click());
    expect(onPickAction).toHaveBeenCalledWith(expect.objectContaining({ id: "settings" }));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("filters actions by keyword and runs one with Enter", async () => {
    const { onPick, onPickAction } = await render("claude");
    expect(rows()).toHaveLength(1);
    await press("Enter");
    expect(onPickAction).toHaveBeenCalledWith(expect.objectContaining({ id: "new-session:claude:terminal" }));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("keeps actions and transcript rows in one keyboard order", async () => {
    const message: GlobalSearchResult = {
      sessionId: "s1",
      itemId: "m1",
      sessionTitle: "로그인 작업",
      workspace: "/work/peacock",
      kind: "message",
      displayText: "로그인 버그",
      snippet: "로그인 버그",
    };
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = {
      productivity: {
        searchTranscripts: vi.fn(async () => [message]),
        searchSessions: vi.fn(async () => []),
      },
    };
    const { onPick, onPickAction } = await render("로그인", vi.fn(), vi.fn(), [
      { id: "login-action", title: "로그인 명령", keywords: "로그인" },
    ]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(rows().map((row) => row.querySelector("strong")?.textContent)).toEqual(["로그인 명령", "로그인 작업"]);
    await press("Enter");
    expect(onPickAction).toHaveBeenCalledWith(expect.objectContaining({ id: "login-action" }));
    expect(onPick).not.toHaveBeenCalled();
    await press("ArrowDown");
    await press("Enter");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1", itemId: "m1" }));
  });
});
