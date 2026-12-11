/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../backend/types";
import { ALL_PROJECTS_ID } from "./project-model";
import { Sidebar } from "./sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION: AgentSession = {
  id: "s-1",
  title: "대화",
  subtitle: "",
  workspace: "/tmp/project",
  runtime: "gjc",
  status: "idle",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#ffffff",
  ownership: "gajae",
  attachment: "attachable",
};

const noop = () => undefined;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** The rail with only the callbacks a backend can honour: the rest are left out, as a phone's are. */
async function mount(callbacks: Record<string, unknown>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(Sidebar, {
        sessions: [SESSION],
        selectedId: SESSION.id,
        projects: [{ id: "/tmp/project", name: "project", root: "/tmp/project", repository: true, sessions: [SESSION] }],
        projectId: ALL_PROJECTS_ID,
        grouping: "status",
        onGroupingChange: noop,
        collapsedProjects: new Set<string>(),
        onToggleProject: noop,
        onProjectChange: noop,
        onOpenRepository: noop,
        onOpenProjects: noop,
        onOpenProjectGithub: noop,
        onOpenProjectFolder: noop,
        searchQuery: "",
        onSearchChange: noop,
        onSearchOpen: noop,
        onSelect: noop,
        inboxCount: 0,
        inboxOpen: false,
        onToggleInbox: noop,
        ...callbacks,
      } as unknown as Parameters<typeof Sidebar>[0]),
    );
  });
  return host;
}

async function rightClickRow(node: HTMLElement): Promise<MouseEvent> {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8, clientY: 8 });
  await act(async () => {
    node.querySelector(".session-row")!.dispatchEvent(event);
  });
  return event;
}

const menuLabels = (node: HTMLElement): string[] =>
  [...node.querySelectorAll(".session-context-menu button")].map((button) => button.textContent!.trim());

describe("the rail on a backend that cannot start, rename, fork, resume, delete or hide a session", () => {
  const all = {
    onCreate: vi.fn(),
    onFork: vi.fn(),
    onResume: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onHide: vi.fn(),
    onSettings: vi.fn(),
  };

  it("draws every one of those controls where the desktop does", async () => {
    const node = await mount(all);
    expect(node.querySelector('.sidebar-actions button[title="새 세션"]')).not.toBeNull();
    expect(node.querySelector('.sidebar-footer button[title="설정"]')).not.toBeNull();
    expect(node.querySelector(".sidebar-actions--no-create")).toBeNull();
    await rightClickRow(node);
    expect(menuLabels(node)).toEqual(["현재 상태에서 포크", "세션 이어서 진행", "이름 변경", "삭제", "목록에서 숨기기"]);
  });

  it("draws none of them when they are left out, and takes the empty list's button and the settings button with them", async () => {
    const node = await mount({});
    expect(node.querySelector('button[title="새 세션"]')).toBeNull();
    expect(node.querySelector(".session-project-add")).toBeNull();
    expect(node.querySelector('.sidebar-footer button[title="설정"]')).toBeNull();
    // the grid loses the column the + button was in, or the search field stops short of the edge
    expect(node.querySelector(".sidebar-actions--no-create")).not.toBeNull();
    // the conversation itself is still there to open
    expect(node.textContent).toContain("대화");
  });

  it("opens no menu, and leaves the browser's own, when nothing in it could be offered", async () => {
    const node = await mount({});
    const event = await rightClickRow(node);
    expect(node.querySelector(".session-context-menu")).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });

  it("draws the empty list's 새 세션 button only when a session can be started", async () => {
    const empty = { sessions: [] as AgentSession[] };
    let node = await mount({ ...empty, ...all });
    expect(node.querySelector(".sidebar-empty__new")).not.toBeNull();
    act(() => root!.unmount());
    host!.remove();
    node = await mount(empty);
    expect(node.querySelector(".sidebar-empty")).not.toBeNull();
    expect(node.querySelector(".sidebar-empty__new")).toBeNull();
  });

  it("offers just the entries it was given", async () => {
    const node = await mount({ onRename: vi.fn() });
    const event = await rightClickRow(node);
    expect(event.defaultPrevented).toBe(true);
    expect(menuLabels(node)).toEqual(["이름 변경"]);
  });
});
