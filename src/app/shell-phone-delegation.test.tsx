/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DelegationBoard, TranscriptPageRequest } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession, TranscriptItem } from "../backend/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  permission: "control" as "view" | "control",
  board: undefined as DelegationBoard | undefined,
  sessions: [] as AgentSession[],
  items: [] as TranscriptItem[],
  listeners: new Set<(event: AgentEvent) => void>(),
  createSession: null as null | ReturnType<typeof import("vitest").vi.fn>,
  resolveToolCall: null as null | ReturnType<typeof import("vitest").vi.fn>,
}));

vi.mock("../backend/use-agent-backend", async () => {
  const { vi: mock } = await import("vitest");
  probe.createSession = mock.fn(async () => ({ ...probe.sessions[0]!, id: "created" }));
  probe.resolveToolCall = mock.fn(async () => undefined);
  const backend = new Proxy(
    {
      get delegations() {
        return probe.board;
      },
      remoteAccess: {
        getStatus: async () => ({ state: "connected" as const, permission: probe.permission, deviceName: "iPhone" }),
        subscribe: () => () => undefined,
        pair: async () => undefined,
        forget: () => undefined,
        refresh: async () => undefined,
      },
      unsupportedActions: new Set(["removeSession", "forkSession", "resumeSession", "compactSession", "cycleThinking", "goalControl", "gitWrite"]),
      usage: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => probe.sessions.map((session) => ({ ...session })),
      listSessionRoots: async () => [{ root: "/work/alpha", name: "alpha" }],
      getTranscript: async () => probe.items,
      getTranscriptPage: async (sessionId: string, request?: TranscriptPageRequest) =>
        selectTranscriptPage(probe.items.filter((item) => item.sessionId === sessionId), request),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      createSession: (input: unknown) => probe.createSession!(input),
      resolveToolCall: (toolId: string, decision: unknown) => probe.resolveToolCall!(toolId, decision),
      subscribe: (listener: (event: AgentEvent) => void) => {
        probe.listeners.add(listener);
        return () => probe.listeners.delete(listener);
      },
      markSessionRead: async () => undefined,
      getGoal: async () => ({ enabled: false, completed: 0, total: 0 }),
    },
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        return () => Promise.resolve(undefined);
      },
    },
  );
  return { useAgentBackend: () => backend };
});
vi.mock("./settings", () => ({ SettingsDialog: () => null }));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));

import App from "./shell";

function session(overrides: Partial<AgentSession> & { id: string }): AgentSession {
  return {
    title: overrides.id,
    subtitle: "alpha",
    workspace: "/work/alpha",
    runtime: "gjc",
    agentKind: "gjc",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 100,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

function record(overrides: Partial<DelegationRecord> & { id: string }): DelegationRecord {
  return {
    requestId: overrides.id,
    conductorSessionId: "conductor",
    agent: "codex",
    access: "write",
    title: "task",
    state: "completed",
    createdAt: 1,
    updatedAt: 1,
    activityAt: 1,
    seq: 1,
    reportedSeq: 0,
    ...overrides,
  };
}

function fakeBoard() {
  const records = [record({ id: "dlg-1", sessionId: "worker" })];
  const wakeOff = new Set<string>();
  const listeners = new Set<(next: typeof records) => void>();
  const wake = (id: string, enabled: boolean) => {
    if (enabled) wakeOff.delete(id);
    else wakeOff.add(id);
    for (const listener of listeners) listener(records);
  };
  const setAutoWake = vi.fn(async (id: string, enabled: boolean) => wake(id, enabled));
  const board: DelegationBoard = {
    list: () => records,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    autoWake: (id) => !wakeOff.has(id),
    setAutoWake,
  };
  return { board, setAutoWake, wake };
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let setAutoWake: ReturnType<typeof fakeBoard>["setAutoWake"];
let wakeElsewhere: ReturnType<typeof fakeBoard>["wake"];

beforeEach(() => {
  const fake = fakeBoard();
  probe.board = fake.board;
  setAutoWake = fake.setAutoWake;
  wakeElsewhere = fake.wake;
  probe.sessions = [
    session({ id: "conductor", orchestrator: true, updatedAtMs: 200 }),
    session({ id: "worker", runtime: "herdr", agentKind: "codex", surfaces: ["terminal"], status: "waiting" }),
  ];
  probe.items = [];
  probe.permission = "control";
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.listeners.clear();
  probe.createSession?.mockClear();
  probe.resolveToolCall?.mockClear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(App));
  });
  await vi.waitFor(() => expect(host!.querySelector(".session-row")).not.toBeNull());
  return host;
}

const rows = (node: HTMLElement) =>
  [...node.querySelectorAll<HTMLElement>(".session-row")].map(
    (row) => [row.querySelector("strong")!.textContent, row.dataset.depth] as const,
  );

const rowNamed = (node: HTMLElement, title: string) =>
  [...node.querySelectorAll<HTMLElement>(".session-row")].find((row) => row.querySelector("strong")!.textContent === title)!;

const click = async (element: Element) => act(async () => (element as HTMLElement).click());

async function settingsSheet(node: HTMLElement) {
  await click(node.querySelector('.sidebar-footer button[title="설정"]')!);
  return vi.waitFor(() => {
    const sheet = document.querySelector<HTMLElement>(".phone-settings-sheet");
    expect(sheet).not.toBeNull();
    return sheet!;
  });
}

const orchestratorToggle = () =>
  [...document.querySelectorAll<HTMLLabelElement>(".new-session-dialog label")]
    .find((label) => label.textContent?.includes("오케스트레이터"))
    ?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

describe("orchestrator mode on a phone", () => {
  it("nests the worker in the drawer and writes the unreceived count on the conductor", async () => {
    const node = await mount();
    await vi.waitFor(() => expect(rows(node)).toEqual([["conductor", "0"], ["worker", "1"]]));
    expect(rowNamed(node, "conductor").querySelector(".session-row__unreceived")!.textContent).toBe("받지 않은 결과 1");
  });

  it("offers the orchestrator toggle and sends it with the new session", async () => {
    const node = await mount();
    await click(node.querySelector('.sidebar-actions button[title="새 세션"]')!);
    await vi.waitFor(() => expect(orchestratorToggle()).not.toBeNull());
    await click(orchestratorToggle()!);
    await vi.waitFor(() =>
      expect(document.querySelector<HTMLButtonElement>('.new-session-dialog button[type="submit"]')!.disabled).toBe(false),
    );
    await act(async () => {
      document.querySelector(".new-session-dialog")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(probe.createSession).toHaveBeenCalledWith(expect.objectContaining({ runtime: "gjc", orchestrator: true }));
  });

  it("switches automatic continuation from the sheet for the conductor that is open", async () => {
    const node = await mount();
    await click(rowNamed(node, "conductor"));
    const sheet = await settingsSheet(node);
    const toggle = sheet.querySelector<HTMLButtonElement>('button[role="switch"][data-switch="auto-wake"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    expect(setAutoWake).toHaveBeenCalledWith("conductor", false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("puts the sheet's switch back and says why when it cannot be saved", async () => {
    setAutoWake.mockRejectedValueOnce(new Error("disk full"));
    const node = await mount();
    await click(rowNamed(node, "conductor"));
    const sheet = await settingsSheet(node);
    const toggle = sheet.querySelector<HTMLButtonElement>('button[data-switch="auto-wake"]')!;
    await click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(sheet.querySelector('[role="alert"]')!.textContent).toContain("disk full");
  });

  it("moves the sheet's switch when it is changed on the Mac while the sheet is open", async () => {
    const node = await mount();
    await click(rowNamed(node, "conductor"));
    const sheet = await settingsSheet(node);
    const toggle = sheet.querySelector<HTMLButtonElement>('button[data-switch="auto-wake"]')!;
    await act(async () => wakeElsewhere("conductor", false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("has no switch in the sheet for a session that conducts nothing", async () => {
    const node = await mount();
    await click(rowNamed(node, "worker"));
    const sheet = await settingsSheet(node);
    expect(sheet.querySelector('[data-switch="auto-wake"]')).toBeNull();
  });

  it("offers neither switch to a view-only phone, but still shows the workers", async () => {
    probe.permission = "view";
    const node = await mount();
    await vi.waitFor(() => expect(node.querySelector('.sidebar-actions button[title="새 세션"]')).toBeNull());
    await click(rowNamed(node, "conductor"));
    await act(async () => {
      rowNamed(node, "conductor").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(node.querySelector('.session-context-menu input[role="switch"]')).toBeNull();
    const sheet = await settingsSheet(node);
    expect(sheet.querySelector('[data-switch="auto-wake"]')).toBeNull();
    expect(rows(node)).toEqual([["conductor", "0"], ["worker", "1"]]);
  });

  it("follows a board that arrives after connecting and goes away on reconnect", async () => {
    const late = probe.board;
    probe.board = undefined;
    const node = await mount();
    expect(rows(node).map(([, depth]) => depth)).toEqual(["0", "0"]);
    const connectionChanged = async () =>
      act(async () => {
        for (const listener of probe.listeners)
          listener({
            type: "connection.updated",
            connection: { state: "connected", backend: "gjc", label: "GJC", detail: "ready", workspace: "/work/alpha" },
          });
      });
    probe.board = late;
    await connectionChanged();
    await vi.waitFor(() => expect(rows(node)).toEqual([["conductor", "0"], ["worker", "1"]]));
    probe.board = undefined;
    await connectionChanged();
    await vi.waitFor(() => expect(rows(node).map(([, depth]) => depth)).toEqual(["0", "0"]));
    expect(node.querySelector(".session-row__unreceived")).toBeNull();
  });

  it("answers a Codex worker's approval from its card", async () => {
    class NoopResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(360);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("transcript-slot") ? 60 : 400;
    });
    probe.items = [
      {
        id: "tool-1",
        kind: "tool",
        sessionId: "worker",
        name: "Bash",
        description: "rm build",
        status: "approval-required",
        command: "rm -r build",
        permissionOptions: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      } as TranscriptItem,
    ];
    const node = await mount();
    await click(rowNamed(node, "worker"));
    const approve = await vi.waitFor(() => {
      const found = node.querySelector<HTMLButtonElement>(".workspace-surface .permission-options button");
      expect(found).not.toBeNull();
      return found!;
    });
    await click(approve);
    expect(probe.resolveToolCall).toHaveBeenCalledWith("tool-1", { optionId: "allow_once" });
  });
});
