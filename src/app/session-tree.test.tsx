/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionTreeEntry } from "../../shared/agent-contract";
import { SessionTreeDialog } from "./session-tree";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const ENTRIES: SessionTreeEntry[] = [
  { id: "u1", role: "user", text: "first question", depth: 0, onPath: true, current: false, rewritable: true },
  { id: "a2", role: "assistant", text: "new answer", depth: 0, onPath: true, current: true, leafId: "c2" },
  { id: "u9", role: "user", text: "abandoned", depth: 1, onPath: false, current: false, rewritable: true },
  { id: "a9", role: "assistant", text: "abandoned answer", depth: 1, onPath: false, current: false },
];

describe("SessionTreeDialog", () => {
  it("lists the tree, marks where the chat is, moves to an entry, and forks or rewrites from a message of yours", async () => {
    const onFork = vi.fn(async () => undefined);
    const onNavigate = vi.fn(async () => undefined);
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(SessionTreeDialog, { load: async () => ENTRIES, onFork, onNavigate, onClose })));
    const rows = [...host.querySelectorAll(".session-tree-entry")];
    expect(rows.map((row) => [row.querySelector(".session-tree-text")?.textContent, row.className.includes("is-current")])).toEqual([
      ["first question", false],
      ["new answer", true],
      ["abandoned", false],
      ["abandoned answer", false],
    ]);
    // another branch's reply: move there
    expect([...rows[3]!.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual(["여기로 이동"]);
    expect((rows[2] as HTMLElement).style.paddingLeft).toBe("26px");
    // a message of yours on any branch: rewrite (in place) or fork; the current entry has nowhere to move
    expect([...rows[2]!.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual(["여기서 다시 쓰기", "여기까지 포크"]);
    expect(rows[1]!.querySelector(".session-tree-actions")).toBeNull();
    const [rewrite, fork] = [...rows[0]!.querySelectorAll("button")];
    await act(async () => fork!.click());
    expect(onFork).toHaveBeenCalledWith(ENTRIES[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => rewrite!.click());
    expect(onNavigate).toHaveBeenCalledWith(ENTRIES[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves in place and goes back to the exact leaf it left, hidden entries included", async () => {
    const onNavigate = vi.fn(async () => undefined);
    const onNavigateLeaf = vi.fn(async () => undefined);
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(createElement(SessionTreeDialog, { load: async () => ENTRIES, onNavigate, onNavigateLeaf, onClose })),
    );
    const move = [...host.querySelectorAll(".session-tree-entry")][3]!.querySelector("button")!;
    await act(async () => move.click());
    expect(onNavigate).toHaveBeenCalledWith(ENTRIES[3]);
    expect(onClose).not.toHaveBeenCalled();
    const back = host.querySelector<HTMLButtonElement>(".session-tree-back")!;
    expect(back.textContent).toContain("이전 위치");
    await act(async () => back.click());
    // a2 is the row the tree shows, but omp's leaf was the hidden c2: restore c2, not a2
    expect(onNavigateLeaf).toHaveBeenCalledWith("c2");
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".session-tree-back")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("falls back to the row itself when the backend cannot move to a raw leaf", async () => {
    const onNavigate = vi.fn(async () => undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(SessionTreeDialog, { load: async () => ENTRIES, onNavigate, onClose: vi.fn() })));
    await act(async () => [...host!.querySelectorAll(".session-tree-entry")][3]!.querySelector("button")!.click());
    await act(async () => host!.querySelector<HTMLButtonElement>(".session-tree-back")!.click());
    expect(onNavigate).toHaveBeenLastCalledWith(ENTRIES[1]);
  });

  it("opens a long tree on its turns and shows every entry on request", async () => {
    const entries: SessionTreeEntry[] = Array.from({ length: 100 }, (_, index) => ({
      id: `e${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `row ${index}`,
      depth: 0,
      onPath: true,
      current: index === 99,
      ...(index % 2 === 0 ? { rewritable: true } : {}),
    }));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(SessionTreeDialog, { load: async () => entries, onClose: vi.fn() })));
    expect(host.querySelectorAll(".session-tree-entry")).toHaveLength(51);
    expect(host.querySelector(".session-tree-filter")?.textContent).toBe("모두 보기");
    expect(host.querySelector(".context-dialog-status")?.textContent).toContain("49개");
    await act(async () => host!.querySelector<HTMLButtonElement>(".session-tree-filter")!.click());
    expect(host.querySelectorAll(".session-tree-entry")).toHaveLength(100);
    expect(host.querySelector(".session-tree-filter")?.textContent).toBe("요약만");
  });

  it("keeps the dialog open with the reason when omp refuses", async () => {
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        createElement(SessionTreeDialog, { load: async () => ENTRIES, onFork: async () => Promise.reject(new Error("Session is busy")), onClose }),
      ),
    );
    await act(async () => host!.querySelector<HTMLButtonElement>(".session-tree-entry button")!.click());
    expect(host.querySelector(".diff-error")?.textContent).toBe("Session is busy");
    expect(onClose).not.toHaveBeenCalled();
  });
});
