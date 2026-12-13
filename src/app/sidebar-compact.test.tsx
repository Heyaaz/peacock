/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../backend/types";
import { ALL_PROJECTS_ID } from "./project-model";
import type { ProjectGroup } from "./project-model";
import { Sidebar } from "./sidebar";
import { COMPACT_LAYOUT_ATTRIBUTE, COMPACT_LAYOUT_QUERY } from "./sidebar-chrome";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => undefined;

function session(index: number, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: `session-${index}`,
    title: `Session ${index}`,
    subtitle: "",
    workspace: "/work/peacock",
    runtime: "gjc",
    agentKind: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#ffffff",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  } as AgentSession;
}

function project(name: string, root: string, sessions: AgentSession[]): ProjectGroup {
  return { id: root, name, root, repository: true, sessions };
}

function props(
  sessions: AgentSession[],
  overrides: Partial<Parameters<typeof Sidebar>[0]> = {},
) {
  return {
    sessions,
    selectedId: sessions[0]?.id ?? null,
    projects: [project("peacock", "/work/peacock", sessions)],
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
    onCreate: noop,
    onSettings: noop,
    ...overrides,
  } as unknown as Parameters<typeof Sidebar>[0];
}

/** A desktop window unless a test says otherwise: the compact rail is desktop-only. */
let desktop = true;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  desktop = true;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        get matches() {
          return query === COMPACT_LAYOUT_QUERY ? desktop : false;
        },
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  document.documentElement.removeAttribute(COMPACT_LAYOUT_ATTRIBUTE);
  vi.restoreAllMocks();
});

async function mount(sidebarProps: Parameters<typeof Sidebar>[0]) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Sidebar, sidebarProps));
  });
  return host;
}

function compact(): void {
  document.documentElement.setAttribute(COMPACT_LAYOUT_ATTRIBUTE, "compact");
}

function rowFor(container: HTMLElement, title: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".session-row")].find(
    (candidate) => candidate.querySelector("strong")?.textContent === title,
  );
  expect(row, `no row titled ${title}`).toBeTruthy();
  return row!;
}

describe("the compact rail's controls", () => {
  it("moves the one session filter into the footer and leaves new and inbox in the actions row", async () => {
    compact();
    const rail = await mount(props([session(0, { status: "idle" })]));
    const actions = rail.querySelector(".sidebar-actions")!;
    const footer = rail.querySelector(".sidebar-footer")!;

    expect(actions.querySelector(".search-field")).toBeNull();
    expect(actions.querySelector('[title="새 세션"]')).toBeTruthy();
    expect(actions.querySelector('[title="Inbox (⌥⌘U)"]')).toBeTruthy();

    expect(rail.querySelectorAll(".search-field")).toHaveLength(1);
    const field = footer.querySelector<HTMLElement>(".search-field")!;
    expect(field.querySelector("input")!.getAttribute("aria-label")).toBe("세션 검색");
    expect(field.querySelector("kbd")!.textContent).toBe("⌘K");
    // Tab reaches the field after the footer's own buttons, which is also where it looks.
    const focusables = [...footer.querySelectorAll<HTMLElement>("button, input")];
    expect(focusables.at(-1)).toBe(field.querySelector("input"));
  });

  it("condenses the row to one line without losing its agent, state, remote chip or shortcut", async () => {
    compact();
    const remote = session(1, {
      title: "Remote session",
      status: "waiting",
      machineId: "machine-1",
      machineName: "pupu",
      usagePercent: 42.7,
    });
    const rail = await mount(
      props([session(0, { status: "running" }), remote, session(2, { status: "failed" })]),
    );

    expect(rowFor(rail, "Session 0").classList.contains("is-selected")).toBe(true);
    expect(rowFor(rail, "Session 0").querySelector(".session-state-dot--running")).toBeTruthy();
    expect(rowFor(rail, "Session 2").querySelector(".session-state-dot--failed")).toBeTruthy();
    const row = rowFor(rail, "Remote session");
    expect(row.querySelector('[data-agent="gjc"]')).toBeTruthy();
    expect(row.querySelector(".session-state-dot--waiting")).toBeTruthy();
    expect(row.querySelector(".session-row__machine-chip")?.textContent).toContain("pupu");
    expect(row.querySelector(".session-row__meta kbd")?.textContent).toMatch(/^⌘\d$/u);
    expect(row.querySelector(".session-context-usage")?.textContent).toBe("42.7%");
    // The whole title is in the tooltip when the one line has to clip it.
    expect(row.querySelector("strong")!.getAttribute("title")).toBe("Remote session");
  });

  it("marks a shell's agent once, at the start of the row", async () => {
    compact();
    const rail = await mount(
      props([session(0, { agentKind: "shell", title: "Terminal" })]),
    );
    const row = rowFor(rail, "Terminal");
    expect(row.querySelector(".session-row__agent [data-agent]")).toBeTruthy();
    expect(row.querySelector(".session-row__agent")!.getAttribute("aria-label")).toBe("터미널 세션");
    // The trailing terminal glyph would be the same fact twice on a 36px line.
    expect(row.querySelector(".session-row__terminal")).toBeTruthy();
  });
});

describe("the compact rail's project sections", () => {
  it("does not repeat the project name on every row, and counts the section's sessions", async () => {
    compact();
    const rows = [
      session(0, { title: "One", subtitle: "peacock", status: "idle" }),
      session(1, { title: "Two", subtitle: "feat/compact-rail", status: "idle" }),
    ];
    const rail = await mount(
      props(rows, {
        projects: [project("peacock", "/work/peacock", rows)],
        grouping: "project",
        projectOf: () => ({ id: "/work/peacock", name: "peacock", kind: "project" }),
      }),
    );

    expect(rowFor(rail, "One").querySelector(".session-row__subtitle-text")).toBeNull();
    expect(rowFor(rail, "Two").querySelector(".session-row__subtitle-text")?.textContent).toBe(
      "feat/compact-rail",
    );
    const count = rail.querySelector(".session-project-count")!;
    expect(count.textContent).toBe("2");
    expect(count.getAttribute("title")).toBe("세션 2개");
  });
});

describe("the standard rail under a compact preference", () => {
  it("keeps the search field in the actions row and wears no compact-only chrome", async () => {
    const rail = await mount(props([session(0)]));
    expect(rail.querySelector(".sidebar-actions .search-field")).toBeTruthy();
    expect(rail.querySelector(".sidebar-footer .search-field")).toBeNull();
    expect(rail.querySelector(".session-row__agent")).toBeNull();
    expect(rail.querySelector(".session-project-count")).toBeNull();
    expect(rail.querySelector(".session-row__topline strong")!.getAttribute("title")).toBeNull();
  });

  it("stays standard on a phone-width window, where the rail is a drawer", async () => {
    compact();
    desktop = false;
    const rail = await mount(props([session(0)]));
    expect(rail.querySelector(".sidebar-actions .search-field")).toBeTruthy();
    expect(rail.querySelector(".sidebar-footer .search-field")).toBeNull();
    expect(rail.querySelector(".session-row__agent")).toBeNull();
  });
});

describe("compact-sidebar.css", () => {
  const css = readFileSync(path.resolve(__dirname, "compact-sidebar.css"), "utf8");
  const source = readFileSync(path.resolve(__dirname, "sidebar.tsx"), "utf8");

  it("draws nothing outside the desktop compact scope", () => {
    expect(css).toContain(`@media (min-width: 721px) {`);
    expect(css).toContain(`:root[data-layout="compact"]`);
    // Every rule is scoped to the opt-in attribute: the standard rail's own CSS is untouched.
    const unscoped = css
      .split("\n")
      .filter((line) => /^\s*\.(session|sidebar|project|usage)-/u.test(line));
    expect(unscoped).toEqual([]);
  });

  it("is imported once, by the rail that obeys it", () => {
    expect(source.split('import "./compact-sidebar.css"').length - 1).toBe(1);
  });
});
