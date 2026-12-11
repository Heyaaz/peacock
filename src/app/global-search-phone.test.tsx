/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import { GlobalSearchDialog } from "./dialogs";

/** The search dialog on a phone (design M6) asks the host, which answers with visible sessions only. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
});

const found: GlobalSearchResult = {
  sessionId: "s-1",
  itemId: "i-1",
  sessionTitle: "배포 작업",
  workspace: "/w",
  kind: "message",
  displayText: "배포를 마쳤다",
  snippet: "배포를 마쳤다",
};

describe("GlobalSearchDialog with a host search", () => {
  it("searches through the given source, not the desktop bridge", async () => {
    const desktop = { searchTranscripts: vi.fn(async () => []), searchSessions: vi.fn(async () => []) };
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = { productivity: desktop };
    const search = { searchTranscripts: vi.fn(async () => [found]), searchSessions: vi.fn(async () => []) };
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(GlobalSearchDialog, {
          query: "배포",
          onQueryChange: () => undefined,
          onClose: () => undefined,
          onPick: () => undefined,
          search,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(search.searchTranscripts).toHaveBeenCalledWith("배포", 40);
    expect(search.searchSessions).toHaveBeenCalledWith("배포", 20);
    expect(desktop.searchTranscripts).not.toHaveBeenCalled();
    expect(document.querySelector(".global-search-results")?.textContent).toContain("배포를 마쳤다");
  });
});
