/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import type { SessionSearchHit } from "../../shared/session-search";
import { setLanguageMode } from "../i18n";
import { GlobalSearchDialog, type SearchTarget } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
  setLanguageMode("ko");
});

const row = (sessionId: string, itemId: string, snippet: string): GlobalSearchResult => ({
  sessionId,
  itemId,
  sessionTitle: `제목 ${sessionId}`,
  workspace: "/work/peacock",
  kind: "message",
  displayText: snippet,
  snippet,
});

const hit = (overrides: Partial<SessionSearchHit> & Pick<SessionSearchHit, "field" | "preview">): SessionSearchHit => ({
  sessionId: "s1",
  sessionTitle: "로그인 작업",
  workspace: "/work/peacock",
  ...overrides,
});

interface Bridge {
  searchTranscripts: ReturnType<typeof vi.fn>;
  searchSessions: ReturnType<typeof vi.fn>;
}

function bridge(transcripts: GlobalSearchResult[], sessions: SessionSearchHit[]): Bridge {
  const stub = {
    searchTranscripts: vi.fn(async () => transcripts),
    searchSessions: vi.fn(async () => sessions),
  };
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = { productivity: stub };
  return stub;
}

function Harness({
  initialQuery,
  onPick,
  onClose,
}: {
  initialQuery: string;
  onPick: (target: SearchTarget) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  return createElement(GlobalSearchDialog, { query, onQueryChange: setQuery, onClose, onPick });
}

async function open(
  initialQuery: string,
  onPick: (target: SearchTarget) => void = () => undefined,
  onClose: () => void = () => undefined,
): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Harness, { initialQuery, onPick, onClose }));
  });
}

const rows = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>(".global-search-results > button")];

async function settled(): Promise<void> {
  // The dialog waits out a 180ms typing pause before it asks; the answers land inside act.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(document.querySelector(".mini-spinner")).toBeNull();
}

describe("GlobalSearchDialog session rows", () => {
  it("shows where each session matched, with the matched words marked, ahead of the transcript rows", async () => {
    const stub = bridge(
      [row("s2", "x1", "…로그인 흐름을 정리했다…")],
      [
        hit({ field: "title", preview: { before: "", match: "로그인", after: " 작업" } }),
        hit({ field: "firstMessage", itemId: "u1", preview: { before: "…버그: ", match: "로그인", after: "이 안 된다" } }),
        hit({ sessionId: "s3", sessionTitle: "배포", field: "lastMessage", itemId: "a9", preview: { before: "", match: "로그인", after: " 수정 배포 완료" } }),
      ],
    );
    await open("로그인");
    await settled();

    expect(stub.searchSessions).toHaveBeenCalledWith("로그인", 20);
    const [title, first, last, body] = rows();
    expect(title!.querySelector("code")?.textContent).toBe("제목");
    expect(title!.querySelector("p")?.textContent).toBe("로그인 작업");
    expect(title!.querySelector("mark")?.textContent).toBe("로그인");
    expect(first!.querySelector("code")?.textContent).toBe("첫 메시지");
    expect(first!.querySelector("p")?.textContent).toBe("…버그: 로그인이 안 된다");
    expect(first!.querySelector("mark")?.textContent).toBe("로그인");
    expect(last!.querySelector("code")?.textContent).toBe("마지막 메시지");
    expect(last!.querySelector("strong")?.textContent).toBe("배포");
    // the transcript rows follow, under their own heading
    expect(body!.querySelector("code")?.textContent).toBe("message");
    expect([...document.querySelectorAll(".global-search-heading")].map((node) => node.textContent)).toEqual(["세션 결과", "대화 내용"]);
  });

  it("says the same in English", async () => {
    setLanguageMode("en");
    bridge([row("s2", "x1", "login flow")], [hit({ field: "firstMessage", itemId: "u1", preview: { before: "", match: "login", after: " bug" } })]);
    await open("login");
    await settled();
    expect(rows()[0]!.querySelector("code")?.textContent).toBe("First message");
    expect([...document.querySelectorAll(".global-search-heading")].map((node) => node.textContent)).toEqual(["Sessions", "Conversation content"]);
  });

  it("opens the message a first or last message hit names, and just the session for a title", async () => {
    bridge(
      [],
      [
        hit({ field: "title", preview: { before: "", match: "로그인", after: " 작업" } }),
        hit({ field: "lastMessage", itemId: "a9", preview: { before: "", match: "로그인", after: "" } }),
      ],
    );
    const picked: SearchTarget[] = [];
    await open("로그인", (target) => picked.push(target));
    await settled();

    await act(async () => rows()[0]!.click());
    await act(async () => rows()[1]!.click());
    expect(picked).toEqual([{ sessionId: "s1" }, { sessionId: "s1", itemId: "a9" }]);
    expect("itemId" in picked[0]!).toBe(false);
  });

  it("lists a message that matched once: as the session row, not again among the transcript rows", async () => {
    bridge(
      [row("s1", "u1", "로그인 버그를 고쳐줘"), row("s1", "u5", "로그인 테스트도 추가")],
      [hit({ field: "firstMessage", itemId: "u1", preview: { before: "", match: "로그인", after: " 버그를 고쳐줘" } })],
    );
    await open("로그인");
    await settled();
    expect(rows().map((button) => button.querySelector("code")?.textContent)).toEqual(["첫 메시지", "message"]);
    expect(rows()[1]!.querySelector("p")?.textContent).toBe("로그인 테스트도 추가");
  });

  it("asks for sessions only from two characters on, and still searches the transcript for one", async () => {
    const stub = bridge([row("s2", "x1", "a long line")], [hit({ field: "title", preview: { before: "", match: "a", after: "" } })]);
    await open("a");
    await settled();
    expect(stub.searchTranscripts).toHaveBeenCalledWith("a", 40);
    expect(stub.searchSessions).not.toHaveBeenCalled();
    expect(rows().map((button) => button.querySelector("code")?.textContent)).toEqual(["message"]);
    expect(document.querySelector(".global-search-heading")).toBeNull();
  });

  it("says nothing was found only when neither list has a row", async () => {
    bridge([], []);
    await open("없는말");
    await settled();
    expect(document.querySelector(".global-search-empty strong")?.textContent).toBe("검색 결과가 없습니다");
    expect(rows()).toHaveLength(0);
  });
});

describe("GlobalSearchDialog keyboard", () => {
  const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>(".global-search-dialog input")!;
  const selected = (): number[] =>
    rows().flatMap((button, index) => (button.getAttribute("aria-selected") === "true" ? [index] : []));

  async function press(key: string, init: KeyboardEventInit & { keyCode?: number } = {}): Promise<KeyboardEvent> {
    const { keyCode, ...rest } = init;
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...rest });
    if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
    await act(async () => {
      input().dispatchEvent(event);
    });
    return event;
  }

  async function typeInto(value: string): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  /** Two session rows and two transcript rows: four stops for the keys. */
  async function openWithRows(onPick: (target: SearchTarget) => void = () => undefined, onClose = () => undefined) {
    bridge(
      [row("s2", "x1", "…로그인 흐름…"), row("s3", "x2", "…로그인 테스트…")],
      [
        hit({ field: "title", preview: { before: "", match: "로그인", after: " 작업" } }),
        hit({ sessionId: "s4", field: "lastMessage", itemId: "a9", preview: { before: "", match: "로그인", after: " 수정" } }),
      ],
    );
    await open("로그인", onPick, onClose);
    await settled();
  }

  const scrolled: string[] = [];
  const originalScroll = Element.prototype.scrollIntoView;
  beforeEach(() => {
    scrolled.length = 0;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this.id);
    };
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = originalScroll;
  });

  it("starts on the first row and names the highlighted row to a screen reader", async () => {
    await openWithRows();
    expect(rows()).toHaveLength(4);
    expect(selected()).toEqual([0]);
    expect(input().getAttribute("role")).toBe("combobox");
    expect(input().getAttribute("aria-activedescendant")).toBe(rows()[0]!.id);
    expect(rows().every((button) => button.getAttribute("role") === "option")).toBe(true);
    const list = document.querySelector(".global-search-results")!;
    expect(list.getAttribute("role")).toBe("listbox");
    expect(input().getAttribute("aria-controls")).toBe(list.id);
    expect(input().getAttribute("aria-expanded")).toBe("true");
  });

  it("moves with the arrows, around both ends, and with Home and End", async () => {
    await openWithRows();
    expect((await press("ArrowDown")).defaultPrevented).toBe(true);
    expect(selected()).toEqual([1]);
    expect(input().getAttribute("aria-activedescendant")).toBe(rows()[1]!.id);
    await press("ArrowDown");
    await press("ArrowDown");
    expect(selected()).toEqual([3]);
    await press("ArrowDown");
    expect(selected()).toEqual([0]);
    expect((await press("ArrowUp")).defaultPrevented).toBe(true);
    expect(selected()).toEqual([3]);
    await press("Home");
    expect(selected()).toEqual([0]);
    await press("End");
    expect(selected()).toEqual([3]);
  });

  it("keeps the highlighted row in view as the keys move it", async () => {
    await openWithRows();
    await press("ArrowDown");
    expect(scrolled).toEqual([rows()[1]!.id]);
    await press("End");
    expect(scrolled.at(-1)).toBe(rows()[3]!.id);
    // the first row scrolls the list to its top instead, so its heading shows too
    const list = document.querySelector<HTMLElement>(".global-search-results")!;
    list.scrollTop = 80;
    await press("Home");
    expect(list.scrollTop).toBe(0);
  });

  it("opens the highlighted row on Enter: a session row as it names itself, a transcript row as it is", async () => {
    const picked: SearchTarget[] = [];
    await openWithRows((target) => picked.push(target));
    expect((await press("Enter")).defaultPrevented).toBe(true);
    await press("ArrowDown");
    await press("Enter");
    await press("End");
    await press("Enter");
    expect(picked).toEqual([
      { sessionId: "s1" },
      { sessionId: "s4", itemId: "a9" },
      expect.objectContaining({ sessionId: "s3", itemId: "x2" }),
    ]);
    expect("itemId" in picked[0]!).toBe(false);
  });

  it("goes back to the first row when the words change", async () => {
    await openWithRows();
    await press("End");
    expect(selected()).toEqual([3]);
    await typeInto("로그인 ");
    await settled();
    expect(rows()).toHaveLength(4);
    expect(selected()).toEqual([0]);
  });

  it("lets the pointer move the highlight, and leaves rows to the keys while it rests", async () => {
    await openWithRows();
    await act(async () => {
      rows()[2]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    expect(selected()).toEqual([2]);
    await press("ArrowDown");
    expect(selected()).toEqual([3]);
  });

  it("ignores the keys while an input method is composing, and with a modifier held", async () => {
    const picked: SearchTarget[] = [];
    await openWithRows((target) => picked.push(target));
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      expect((await press("ArrowDown", init)).defaultPrevented).toBe(false);
      expect((await press("Enter", init)).defaultPrevented).toBe(false);
    }
    expect(selected()).toEqual([0]);
    expect(picked).toEqual([]);
    // Shift+End selects the box's text; Cmd/Ctrl+Enter is not a plain Enter
    expect((await press("End", { shiftKey: true })).defaultPrevented).toBe(false);
    await press("Enter", { metaKey: true });
    expect(selected()).toEqual([0]);
    expect(picked).toEqual([]);
  });

  it("does nothing on the arrows or Enter while there is no row", async () => {
    const picked: SearchTarget[] = [];
    bridge([], []);
    await open("없는말", (target) => picked.push(target));
    await settled();
    expect(rows()).toHaveLength(0);
    expect((await press("ArrowDown")).defaultPrevented).toBe(false);
    expect((await press("Enter")).defaultPrevented).toBe(false);
    expect(picked).toEqual([]);
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".global-search-results")!.hasAttribute("role")).toBe(false);
  });

  it("says how many rows it found, once, in a status line", async () => {
    const status = () => document.querySelector(".global-search-status")!;
    expect(status()).toBeNull();
    await openWithRows();
    expect(status().getAttribute("role")).toBe("status");
    expect(status().getAttribute("aria-live")).toBe("polite");
    expect(status().textContent).toBe("결과 4개");
    act(() => root?.unmount());
    host?.remove();

    bridge([row("s2", "x1", "한 줄")], []);
    await open("한 줄");
    await settled();
    expect(status().textContent).toBe("결과 1개");
    act(() => root?.unmount());
    host?.remove();

    bridge([], []);
    await open("없는말");
    await settled();
    expect(status().textContent).toBe("검색 결과가 없습니다");
  });

  it("says the count in English", async () => {
    setLanguageMode("en");
    await openWithRows();
    expect(document.querySelector(".global-search-status")!.textContent).toBe("4 results");
  });
});

describe("GlobalSearchDialog clearing", () => {
  const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>(".global-search-dialog input")!;
  const clear = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>(".global-search-clear");

  async function press(key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    await act(async () => {
      input().dispatchEvent(event);
    });
    return event;
  }

  it("shows the × only while there is something to clear", async () => {
    bridge([], []);
    await open("");
    expect(clear()).toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "로");
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(clear()).not.toBeNull();
    expect(clear()!.getAttribute("aria-label")).toBe("검색어 지우기");
  });

  it("takes Escape one layer at a time: the words first, the dialog on the next press", async () => {
    bridge([row("s2", "x1", "로그인")], []);
    let closed = 0;
    await open("로그인", undefined, () => (closed += 1));
    await settled();
    expect(rows()).toHaveLength(1);

    const first = await press("Escape");
    expect(first.defaultPrevented).toBe(true);
    expect(input().value).toBe("");
    expect(closed).toBe(0);
    expect(clear()).toBeNull();
    expect(rows()).toHaveLength(0);
    expect(document.querySelector(".global-search-empty strong")?.textContent).toBe("모든 Peacock 대화를 검색합니다");

    await press("Escape");
    expect(closed).toBe(1);
  });

  it("treats Escape as a cancelled word, not a clear or a close, while an input method is composing", async () => {
    bridge([], []);
    let closed = 0;
    await open("로그인", undefined, () => (closed += 1));
    await press("Escape", { isComposing: true });
    expect(input().value).toBe("로그인");
    expect(closed).toBe(0);
  });

  it("clears with the ×, keeping the cursor in the box", async () => {
    bridge([row("s2", "x1", "로그인")], []);
    await open("로그인");
    await settled();
    input().blur();
    expect(document.activeElement).not.toBe(input());

    // pressed, it must not take the focus from the box
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      clear()!.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);

    await act(async () => clear()!.click());
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
    expect(clear()).toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it("leaves the × alone while a word is being composed, and clears once it is committed or the box is left", async () => {
    bridge([], []);
    await open("로그");
    const fire = (type: string) => act(async () => void input().dispatchEvent(new Event(type, { bubbles: true })));

    await fire("compositionstart");
    await act(async () => clear()!.click());
    expect(input().value).toBe("로그");

    await fire("compositionend");
    await act(async () => clear()!.click());
    expect(input().value).toBe("");

    // leaving the box also ends the word, so a stale "composing" cannot lock the × for good
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "로");
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fire("compositionstart");
    await fire("focusout");
    await act(async () => clear()!.click());
    expect(input().value).toBe("");
  });

  it("names the × in English", async () => {
    setLanguageMode("en");
    bridge([], []);
    await open("login");
    expect(clear()!.getAttribute("aria-label")).toBe("Clear search");
  });
});
