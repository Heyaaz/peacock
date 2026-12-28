/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { ALL_PROJECTS_ID } from "./project-model";
import { Sidebar, type SidebarProps } from "./sidebar";
import type { SidebarDelegations } from "./use-delegations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

function session(overrides: Partial<AgentSession> & { id: string }): AgentSession {
  return {
    title: overrides.id,
    subtitle: "",
    workspace: "/tmp/project",
    runtime: "herdr",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 100,
    pinned: false,
    unread: false,
    accent: "#ffffff",
    ownership: "gajae",
    attachment: "attached",
    agentKind: "claude",
    ...overrides,
  };
}

function delegations(overrides: Partial<SidebarDelegations> = {}): SidebarDelegations {
  const wakeOff = new Set<string>();
  return {
    conductorOf: new Map([["worker", "conductor"]]),
    conductors: new Set(["conductor"]),
    unreceived: new Map(),
    autoWake: (id) => !wakeOff.has(id),
    subscribe: () => () => undefined,
    setAutoWake: vi.fn(async (id: string, enabled: boolean) => {
      if (enabled) wakeOff.delete(id);
      else wakeOff.add(id);
    }),
    ...overrides,
  };
}

const noop = () => undefined;

async function draw(
  sessions: AgentSession[],
  board: SidebarDelegations | undefined,
  extra: Partial<SidebarProps> = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await redraw(sessions, board, extra);
  return container;
}

async function redraw(
  sessions: AgentSession[],
  board: SidebarDelegations | undefined,
  extra: Partial<SidebarProps> = {},
) {
  await act(async () => {
    root!.render(
      createElement(Sidebar, {
        sessions,
        selectedId: null,
        projects: [],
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
        inboxCount: 0,
        inboxOpen: false,
        onToggleInbox: noop,
        searchQuery: "",
        onSearchChange: noop,
        onSearchOpen: noop,
        onSelect: noop,
        onRename: noop,
        onDelete: noop,
        ...(board ? { delegations: board } : {}),
        ...extra,
      }),
    );
  });
}

const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".session-row")];

const titles = (container: HTMLElement) => rows(container).map((row) => row.querySelector("strong")!.textContent);

async function openMenu(container: HTMLElement, title: string) {
  const row = rows(container).find((candidate) => candidate.querySelector("strong")!.textContent === title)!;
  await act(async () => {
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
}

const wakeSwitch = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('.session-context-menu input[role="switch"]');

describe("the sidebar with workers", () => {
  const sessions = [
    session({ id: "worker", status: "waiting", updatedAtMs: 300 }),
    session({ id: "other", updatedAtMs: 200 }),
    session({ id: "conductor", orchestrator: true }),
  ];

  it("indents the worker right below its conductor, in the order focus moves", async () => {
    const container = await draw(sessions, delegations());
    expect(titles(container)).toEqual(["conductor", "worker", "other"]);
    const [conductor, worker] = rows(container);
    expect(worker!.classList.contains("session-row--nested")).toBe(true);
    expect(worker!.dataset.depth).toBe("1");
    expect(conductor!.classList.contains("session-row--nested")).toBe(false);
    expect(worker!.querySelector(".session-state-dot--waiting")).not.toBeNull();
  });

  it("marks workers and forks as branches of one line and leaves none when they are folded away", async () => {
    const container = await draw(
      [
        session({ id: "conductor", updatedAtMs: 500 }),
        session({ id: "worker", updatedAtMs: 400 }),
        session({ id: "fork", parentId: "conductor", updatedAtMs: 300 }),
        session({ id: "other", updatedAtMs: 100 }),
      ],
      delegations(),
    );
    const marks = () =>
      rows(container).map((row) => [
        row.querySelector("strong")!.textContent,
        row.classList.contains("session-row--nested"),
        row.classList.contains("session-row--branch-end"),
      ]);
    expect(marks()).toEqual([
      ["conductor", false, false],
      ["worker", true, false],
      ["fork", true, true],
      ["other", false, false],
    ]);
    await act(async () => container.querySelector<HTMLButtonElement>(".session-family-toggle")!.click());
    expect(container.querySelector(".session-row--nested, .session-row--branch-end")).toBeNull();
  });

  it("leaves the list as it was without a board", async () => {
    const container = await draw(sessions, undefined);
    expect(titles(container)).toEqual(["worker", "other", "conductor"]);
    expect(rows(container).every((row) => row.dataset.depth === "0")).toBe(true);
    await openMenu(container, "conductor");
    expect(wakeSwitch(container)).toBeNull();
  });

  it("writes how many results the conductor has not received, and nothing when there are none", async () => {
    const container = await draw(
      [session({ id: "conductor", subtitle: "project" }), session({ id: "quiet" })],
      delegations({ unreceived: new Map([["conductor", 2]]) }),
    );
    const [conductor, quiet] = rows(container);
    expect(conductor!.querySelector(".session-row__subtitle")!.textContent).toBe("받지 않은 결과 2·project");
    expect(quiet!.textContent).not.toContain("받지 않은 결과");
  });

  it("keeps the worker under its conductor after 더 보기 is pressed", async () => {
    const busy = [1, 2, 3, 4, 5].map((n) => session({ id: `busy-${n}`, status: "running", updatedAtMs: 1_000 + n }));
    const container = await draw(
      [...busy, session({ id: "conductor", status: "running", updatedAtMs: 400 }), session({ id: "worker", updatedAtMs: 500 })],
      delegations(),
    );
    const more = () => container.querySelector<HTMLButtonElement>(".session-more")!;
    const depthOfWorker = () =>
      rows(container).find((row) => row.querySelector("strong")!.textContent === "worker")!.dataset.depth;
    expect(depthOfWorker()).toBe("0");
    await act(async () => more().click());
    expect(titles(container).slice(-2)).toEqual(["conductor", "worker"]);
    expect(titles(container)).toHaveLength(7);
    expect(depthOfWorker()).toBe("1");
    expect(more().textContent).toBe("접기");
    await act(async () => more().click());
    expect(depthOfWorker()).toBe("0");
  });

  it("calls the folded rows workers", async () => {
    const container = await draw([session({ id: "conductor" }), session({ id: "worker" })], delegations());
    const toggle = container.querySelector<HTMLButtonElement>(".session-family-toggle")!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-label")).toBe("Worker 1 hidden");
  });

  it("has the switch on a conductor only, on unless it was turned off, and saves a change", async () => {
    const board = delegations();
    const container = await draw(sessions, board);
    await openMenu(container, "other");
    expect(wakeSwitch(container)).toBeNull();
    await openMenu(container, "conductor");
    const input = wakeSwitch(container)!;
    expect(input.closest("label")!.textContent).toContain("워커가 끝나면 자동으로 이어가기");
    expect(input.checked).toBe(true);
    await act(async () => input.click());
    expect(board.setAutoWake).toHaveBeenCalledWith("conductor", false);
    expect(wakeSwitch(container)!.checked).toBe(false);
  });

  it("shows the switch off for a conductor that turned it off, also before it has any worker", async () => {
    const container = await draw(
      [session({ id: "fresh", orchestrator: true })],
      delegations({ conductorOf: new Map(), conductors: new Set(), autoWake: () => false }),
    );
    await openMenu(container, "fresh");
    expect(wakeSwitch(container)!.checked).toBe(false);
  });

  it("puts the switch back when the change could not be saved", async () => {
    const setAutoWake = vi.fn(async () => {
      throw new Error("disk full");
    });
    const container = await draw(sessions, delegations({ setAutoWake }));
    await openMenu(container, "conductor");
    await act(async () => wakeSwitch(container)!.click());
    expect(wakeSwitch(container)!.checked).toBe(true);
    expect(wakeSwitch(container)!.disabled).toBe(false);
  });

  it("keeps the wider menu on screen when it is opened near the right edge", async () => {
    const container = await draw(sessions, delegations());
    const row = rows(container).find((candidate) => candidate.textContent!.includes("conductor"))!;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: window.innerWidth - 20, clientY: 10 }),
      );
    });
    const menu = container.querySelector<HTMLElement>(".session-context-menu")!;
    expect(menu.style.left).toBe(`${window.innerWidth - 228}px`);
  });

  it("speaks English when English is chosen", async () => {
    setLanguageMode("en");
    const container = await draw(sessions, delegations({ unreceived: new Map([["conductor", 1]]) }));
    expect(container.textContent).toContain("Results not received: 1");
    await openMenu(container, "conductor");
    expect(wakeSwitch(container)!.closest("label")!.textContent).toContain("Resume automatically when a worker finishes");
  });
});

describe("finished workers in the sidebar", () => {
  const sessions = [session({ id: "conductor", orchestrator: true }), session({ id: "worker" })];
  const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>(".session-family-toggle")!;
  const cleanup = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('button[aria-label="완료된 워커 정리"]');
  const press = (button: HTMLButtonElement) => act(async () => button.click());

  it("folds them by default, then reveals, collapses and returns", async () => {
    const container = await draw(sessions, delegations(), { restingWorkers: new Set(["worker"]) });
    expect(titles(container)).toEqual(["conductor"]);
    expect(toggle(container).getAttribute("aria-expanded")).toBe("false");
    expect(toggle(container).textContent).toContain("1");
    await press(toggle(container));
    expect(titles(container)).toEqual(["conductor", "worker"]);
    await press(toggle(container));
    expect(titles(container)).toEqual(["conductor"]);
    await press(toggle(container));
    expect(titles(container)).toEqual(["conductor"]);
    await press(toggle(container));
    expect(titles(container)).toEqual(["conductor", "worker"]);
  });

  it("reclaims in one click and stays disabled until that is over", async () => {
    let finish: () => void = noop;
    const onReclaimWorkers = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const onSelect = vi.fn();
    const container = await draw(sessions, delegations(), {
      cleanableByConductor: new Map([["conductor", 1]]),
      onReclaimWorkers,
      onSelect,
    });
    await press(cleanup(container)!);
    expect(onReclaimWorkers).toHaveBeenCalledExactlyOnceWith("conductor", expect.any(Function));
    expect(onSelect).not.toHaveBeenCalled();
    expect(cleanup(container)!.disabled).toBe(true);
    await act(async () => finish());
    expect(cleanup(container)!.disabled).toBe(false);
  });

  it("shows how far the cleanup is and keeps the button and the folded workers until it ends", async () => {
    let finish: () => void = noop;
    let report: (done: number, total: number) => void = noop;
    const onReclaimWorkers: NonNullable<SidebarProps["onReclaimWorkers"]> = (_id, onProgress) => {
      report = onProgress;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    };
    const cleanable = { cleanableByConductor: new Map([["conductor", 2]]), restingWorkers: new Set(["worker"]), onReclaimWorkers };
    const container = await draw(sessions, delegations(), cleanable);
    expect(cleanup(container)!.textContent).toBe("정리");
    await press(cleanup(container)!);
    expect(cleanup(container)!.textContent).toBe("확인 중…");
    expect(cleanup(container)!.getAttribute("aria-busy")).toBe("true");
    await act(async () => report(0, 2));
    expect(cleanup(container)!.textContent).toBe("정리 중 1/2");
    await redraw(sessions, delegations(), { ...cleanable, cleanableByConductor: new Map(), restingWorkers: new Set() });
    await act(async () => report(1, 2));
    expect(cleanup(container)!.textContent).toBe("정리 중 2/2");
    expect(titles(container)).toEqual(["conductor"]);
    await act(async () => finish());
    expect(cleanup(container)).toBeNull();
    expect(titles(container)).toEqual(["conductor", "worker"]);
  });

  it("keeps a worker whose terminal is still starting under its conductor", async () => {
    const starting = [sessions[0]!, session({ id: "worker", status: "unknown", terminalStartup: "starting" })];
    const container = await draw(starting, delegations());
    expect(titles(container)).toEqual(["conductor", "worker"]);
    expect(container.textContent).not.toContain("상태 확인 필요");
    await redraw([sessions[0]!, session({ id: "worker", status: "unknown" })], delegations());
    expect(container.textContent).toContain("상태 확인 필요");
  });

  it("offers no cleanup without a handler or anything to clean", async () => {
    const container = await draw(sessions, delegations(), { onReclaimWorkers: vi.fn() });
    expect(cleanup(container)).toBeNull();
  });
});
