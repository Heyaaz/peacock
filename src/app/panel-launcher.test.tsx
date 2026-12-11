/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguageMode } from "../i18n";
import { PanelLauncher, PanelListButton, panelLauncherItems, type PanelLauncherProps } from "./panel-launcher";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

/** One callback per entry the list can hold, so a test can say which of them it offers. */
function callbacks() {
  return {
    onOpenBrowser: vi.fn(),
    onOpenFiles: vi.fn(),
    onOpenDiff: vi.fn(),
    onOpenInspector: vi.fn(),
    onOpenSubagents: vi.fn(),
    onOpenSideChat: vi.fn(),
    onOpenTree: vi.fn(),
    onHandoff: vi.fn(),
  };
}

async function mount(props: Partial<PanelLauncherProps> & { onClose?: () => void } = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onClose = props.onClose ?? vi.fn();
  await act(async () => {
    root!.render(createElement(PanelLauncher, { ...props, onClose }));
  });
  return { onClose };
}

const items = () => [...host.querySelectorAll<HTMLButtonElement>("button[data-launcher-item]")];
const ids = () => items().map((button) => button.dataset.launcherItem);
const labels = () => items().map((button) => button.querySelector(".panel-launcher__label")?.textContent);

async function press(target: Element, key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("the panels the list offers", () => {
  it("lists every panel in the order the header's buttons used to have, with their names", async () => {
    await mount(callbacks());
    expect(ids()).toEqual(["browser", "files", "diff", "inspector", "subagents", "side", "tree", "handoff"]);
    expect(labels()).toEqual([
      "브라우저 열기",
      "파일 열기",
      "변경 파일 보기",
      "세션 정보",
      "서브에이전트",
      "사이드 채팅",
      "대화 트리 열기",
      "다른 에이전트로 이어가기",
    ]);
  });

  it("offers only the panels whose callbacks are given", async () => {
    const all = callbacks();
    await mount({ onOpenDiff: all.onOpenDiff, onOpenInspector: all.onOpenInspector, onHandoff: all.onHandoff });
    expect(ids()).toEqual(["diff", "inspector", "handoff"]);
  });

  it("offers a terminal agent's chat none of GJC's own panels", async () => {
    // what the shell hands a Claude Code chat: the browser and the files, and the hand-off to another agent
    const all = callbacks();
    await mount({ onOpenBrowser: all.onOpenBrowser, onOpenFiles: all.onOpenFiles, onHandoff: all.onHandoff });
    expect(ids()).toEqual(["browser", "files", "handoff"]);
  });

  it("lists nothing when nothing is offered, without breaking", async () => {
    await mount();
    expect(ids()).toEqual([]);
    expect(host.querySelector(".panel-launcher")).not.toBeNull();
  });

  it("names the shortcut of the side chat, and of no other entry", async () => {
    await mount(callbacks());
    const hints = items().map((button) => button.querySelector(".panel-launcher__hint")?.textContent ?? null);
    expect(hints).toEqual([null, null, null, null, null, "⌘⇧B", null, null]);
  });

  it("carries the attributes that other code and the smoke scripts find the entries by", async () => {
    await mount(callbacks());
    expect(host.querySelectorAll("[data-session-info]")).toHaveLength(1);
    expect(host.querySelector("[data-session-info]")?.textContent).toContain("세션 정보");
    expect(host.querySelectorAll("[data-handoff]")).toHaveLength(1);
    expect(host.querySelector("[data-handoff]")?.textContent).toContain("다른 에이전트로 이어가기");
  });

  it("speaks English where the language is English", async () => {
    setLanguageMode("en");
    await mount(callbacks());
    expect(labels()).toEqual([
      "Open browser",
      "Open files",
      "View changed files",
      "Session info",
      "Subagents",
      "Side chat",
      "Open conversation tree",
      "Continue with another agent",
    ]);
  });

  it("tells the shell which entries a set of callbacks stands for", () => {
    const all = callbacks();
    expect(panelLauncherItems({})).toEqual([]);
    expect(panelLauncherItems({ onHandoff: all.onHandoff, onOpenBrowser: all.onOpenBrowser })).toEqual([
      "browser",
      "handoff",
    ]);
    expect(panelLauncherItems(all)).toHaveLength(8);
  });
});

describe("choosing an entry", () => {
  it.each([
    ["browser", "onOpenBrowser"],
    ["files", "onOpenFiles"],
    ["diff", "onOpenDiff"],
    ["inspector", "onOpenInspector"],
    ["subagents", "onOpenSubagents"],
    ["side", "onOpenSideChat"],
    ["tree", "onOpenTree"],
    ["handoff", "onHandoff"],
  ] as const)("calls only the callback of %s", async (id, callback) => {
    const all = callbacks();
    const { onClose } = await mount(all);
    const entry = items().find((button) => button.dataset.launcherItem === id)!;
    await act(async () => entry.click());
    for (const [name, mock] of Object.entries(all)) expect(mock).toHaveBeenCalledTimes(name === callback ? 1 : 0);
    // closing the list is the shell's to do, along with opening the panel
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("the keyboard", () => {
  it("puts the focus on the first entry when the list opens", async () => {
    await mount(callbacks());
    expect(document.activeElement).toBe(items()[0]);
  });

  it("leaves every entry in the Tab order and moves between them with the arrow keys", async () => {
    await mount(callbacks());
    expect(items().every((button) => button.tabIndex === 0)).toBe(true);
    const down = await press(document.activeElement!, "ArrowDown");
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(items()[1]);
    await press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(items()[2]);
    await press(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(items()[1]);
  });

  it("goes round at either end, and to the ends with Home and End", async () => {
    await mount(callbacks());
    await press(document.activeElement!, "ArrowUp");
    expect(document.activeElement).toBe(items().at(-1));
    await press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(items()[0]);
    await press(document.activeElement!, "End");
    expect(document.activeElement).toBe(items().at(-1));
    await press(document.activeElement!, "Home");
    expect(document.activeElement).toBe(items()[0]);
  });

  it("enters the list from the close button with an arrow key", async () => {
    await mount(callbacks());
    const close = host.querySelector<HTMLButtonElement>("header button")!;
    close.focus();
    await press(close, "ArrowDown");
    expect(document.activeElement).toBe(items()[0]);
  });

  it("leaves arrow keys with a modifier to whoever wants them", async () => {
    await mount(callbacks());
    const event = await press(document.activeElement!, "ArrowDown", { metaKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(items()[0]);
  });

  it("closes the list on Escape, and marks the key taken so the shell does not stop the run with it", async () => {
    const { onClose } = await mount(callbacks());
    const event = await press(document.activeElement!, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("gives the focus back to the button that opened it", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await mount(callbacks());
    expect(document.activeElement).toBe(items()[0]);
    await press(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(opener);
  });

  it("closes from its own button too", async () => {
    const { onClose } = await mount(callbacks());
    const close = host.querySelector<HTMLButtonElement>("header button")!;
    expect(close.getAttribute("aria-label")).toBe("닫기");
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("is a landmark with a name, and every entry has text to read", async () => {
    await mount(callbacks());
    expect(host.querySelector("aside")?.getAttribute("aria-label")).toBe("패널 목록");
    for (const button of items()) expect(button.textContent?.trim()).not.toBe("");
  });
});

describe("the way back from a panel", () => {
  it("is a small button named for the list, which calls what it is given", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const onClick = vi.fn();
    await act(async () => {
      root!.render(createElement(PanelListButton, { onClick }));
    });
    const button = host.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("패널 목록");
    expect(button.getAttribute("title")).toBe("패널 목록");
    expect(button.classList.contains("panel-list-button")).toBe(true);
    // not an .icon-button: the smoke scripts reach a panel's close button as the first one
    expect(button.classList.contains("icon-button")).toBe(false);
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
