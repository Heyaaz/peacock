/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function Harness({ initialQuery, onPick }: { initialQuery: string; onPick: (target: SearchTarget) => void }) {
  const [query, setQuery] = useState(initialQuery);
  return createElement(GlobalSearchDialog, { query, onQueryChange: setQuery, onClose: () => undefined, onPick });
}

async function open(initialQuery: string, onPick: (target: SearchTarget) => void = () => undefined): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Harness, { initialQuery, onPick }));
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
