/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Automation,
  AutomationDesktopBridge,
  AutomationRun,
} from "../../shared/automation-ipc";
import type { TranscriptPageRequest } from "../../shared/agent-contract";
import { selectTranscriptPage } from "../../shared/transcript-page";
import type { AgentEvent, AgentSession } from "../backend/types";
import { InboxView } from "./inbox-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const probe = vi.hoisted(() => ({
  transcript: null as null | { sessionId: string },
  markRead: [] as string[],
  cancelled: [] as string[],
  sessions: [] as AgentSession[],
  listeners: [] as ((event: AgentEvent) => void)[],
}));

function session(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: "session",
    title: "Session",
    subtitle: "",
    workspace: "/work/alpha",
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

vi.mock("../backend/use-agent-backend", () => {
  const backend = new Proxy(
    {
      remoteAccess: undefined,
      usage: undefined,
      unsupportedActions: undefined,
      getConnection: async () => ({
        state: "connected" as const,
        backend: "gjc" as const,
        label: "GJC",
        detail: "ready",
        workspace: "/work/alpha",
      }),
      listSessions: async () => probe.sessions.map((row) => ({ ...row })),
      getTranscript: async () => [],
      getTranscriptPage: async (_id: string, request?: TranscriptPageRequest) =>
        selectTranscriptPage([], request),
      getTranscriptRevision: async () => undefined,
      getTranscriptChanges: async () => ({ kind: "patch" as const, items: [] }),
      subscribe: (listener: (event: AgentEvent) => void) => {
        probe.listeners.push(listener);
        return () => {
          probe.listeners = probe.listeners.filter((entry) => entry !== listener);
        };
      },
      markSessionRead: async (sessionId: string) => {
        probe.markRead.push(sessionId);
      },
      cancelRun: async (sessionId: string) => {
        probe.cancelled.push(sessionId);
      },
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

vi.mock("./composer", () => ({
  Composer: () => null,
  subscribeComposerReleaseRetry: () => () => undefined,
  releaseQueuedSession: async () => undefined,
}));
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
  Transcript: (props: { sessionId: string }) => {
    probe.transcript = props;
    return null;
  },
}));
vi.mock("./dialogs", () => ({
  DeleteSessionDialog: () => null,
  GlobalSearchDialog: () => null,
  NewSessionDialog: () => null,
  ResumeSessionDialog: () => null,
}));
vi.mock("./inspector", () => ({
  DiffPanel: () => null,
  GoalProgressRow: () => null,
  Inspector: () => null,
}));
vi.mock("./settings", () => ({ SettingsDialog: () => null }));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));

import App from "./shell";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  probe.transcript = null;
  probe.markRead = [];
  probe.cancelled = [];
  probe.sessions = [];
  probe.listeners = [];
  vi.restoreAllMocks();
});

async function mount(node: ReturnType<typeof createElement>): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

function inbox(): HTMLElement | null {
  return document.querySelector<HTMLElement>("main.inbox-view");
}

function sectionRows(sectionId: string): string[] {
  return [
    ...(inbox()?.querySelectorAll<HTMLElement>(
      `[data-section="${sectionId}"] .inbox-row strong`,
    ) ?? []),
  ].map((node) => node.textContent ?? "");
}

function rowButton(title: string): HTMLButtonElement {
  const row = [
    ...inbox()!.querySelectorAll<HTMLButtonElement>(".inbox-row__button"),
  ].find((button) => button.querySelector("strong")?.textContent === title);
  if (!row) throw new Error(`no inbox row titled ${title}`);
  return row;
}

describe("Inbox inside the shell", () => {
  it("lists every project's sessions by group, opens the clicked one and marks it read", async () => {
    probe.sessions = [
      session({ id: "a-run", title: "알파 작업", status: "running", workspace: "/work/alpha", updatedAtMs: 4 }),
      session({ id: "a-wait", title: "알파 승인", status: "waiting", workspace: "/work/alpha", updatedAtMs: 3 }),
      session({ id: "b-fail", title: "베타 실패", status: "failed", workspace: "/work/beta", updatedAtMs: 2 }),
      session({ id: "c-done", title: "감마 완료", status: "idle", unread: true, workspace: "/work/gamma", updatedAtMs: 1 }),
      session({ id: "c-read", title: "감마 읽음", status: "idle", workspace: "/work/gamma", updatedAtMs: 0 }),
    ];
    await mount(createElement(App));
    await vi.waitFor(() => expect(probe.transcript).not.toBeNull());
    const before = probe.transcript!.sessionId;

    const entry = document.querySelector<HTMLButtonElement>(".inbox-entry");
    expect(entry?.querySelector(".inbox-entry__count")?.textContent).toBe("3");
    await act(async () => entry!.click());
    await vi.waitFor(() => expect(inbox()).not.toBeNull());
    await vi.waitFor(() => expect(sectionRows("waiting")).toEqual(["알파 승인"]));
    expect(sectionRows("failed")).toEqual(["베타 실패"]);
    expect(sectionRows("completed")).toEqual(["감마 완료"]);
    expect(sectionRows("working")).toEqual(["알파 작업"]);
    expect(inbox()!.textContent).not.toContain("감마 읽음");
    const projects = [
      ...inbox()!.querySelectorAll(".inbox-group > header span"),
    ].map((node) => node.textContent);
    expect(projects).toEqual(["alpha", "beta", "gamma", "alpha"]);

    const target = before === "c-done" ? "베타 실패" : "감마 완료";
    const targetId = before === "c-done" ? "b-fail" : "c-done";
    await act(async () => rowButton(target).click());

    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe(targetId));
    expect(inbox()).toBeNull();
    await vi.waitFor(() => expect(probe.markRead).toContain(targetId));
  });

  it("marks the already selected session read when its row is opened", async () => {
    probe.sessions = [
      session({ id: "only", title: "단독 완료", status: "idle", unread: true }),
    ];
    await mount(createElement(App));
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe("only"));
    probe.markRead = [];

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "¨", code: "KeyU", metaKey: true, altKey: true }),
      );
    });
    await vi.waitFor(() => expect(inbox()).not.toBeNull());
    await vi.waitFor(() => expect(sectionRows("completed")).toEqual(["단독 완료"]));
    await act(async () => rowButton("단독 완료").click());

    expect(inbox()).toBeNull();
    expect(probe.markRead).toEqual(["only"]);
  });

  it("marks the session on screen read when its turn finishes there, but not behind another app", async () => {
    probe.sessions = [session({ id: "only", title: "보는 중", status: "running" })];
    await mount(createElement(App));
    await vi.waitFor(() => expect(probe.transcript?.sessionId).toBe("only"));
    const finish = async () => {
      await act(async () => {
        for (const listener of probe.listeners)
          listener({ type: "session.updated", session: session({ id: "only", title: "보는 중", unread: true }) });
      });
    };

    const hidden = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    probe.markRead = [];
    await finish();
    expect(probe.markRead).toEqual([]);

    hidden.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(probe.markRead).toEqual(["only"]);

    probe.markRead = [];
    await act(async () => {
      for (const listener of probe.listeners)
        listener({ type: "session.updated", session: session({ id: "only", title: "보는 중" }) });
    });
    await finish();
    expect(probe.markRead).toEqual(["only"]);
  });

  it("toggles with ⌥⌘U and leaves on Escape without touching the run behind it", async () => {
    probe.sessions = [session({ id: "s", status: "running" })];
    await mount(createElement(App));
    await vi.waitFor(() => expect(probe.transcript).not.toBeNull());
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", init));
      });

    await press({ key: "u", code: "KeyU", metaKey: true });
    expect(inbox()).toBeNull();
    await press({ key: "¨", code: "KeyU", metaKey: true, altKey: true });
    await vi.waitFor(() => expect(inbox()).not.toBeNull());
    await press({ key: "¨", code: "KeyU", metaKey: true, altKey: true });
    expect(inbox()).toBeNull();

    await press({ key: "¨", code: "KeyU", metaKey: true, altKey: true });
    await vi.waitFor(() => expect(inbox()).not.toBeNull());
    await press({ key: "Escape", code: "Escape" });
    expect(inbox()).toBeNull();
    expect(probe.cancelled).toEqual([]);

    // The same key in the conversation is still the abort gesture.
    await press({ key: "Escape", code: "Escape" });
    expect(probe.cancelled).toEqual(["s"]);
  });
});

describe("InboxView automation runs", () => {
  const nightly: Automation = {
    id: "auto-1",
    name: "야간 점검",
    prompt: "check",
    workspace: "/work/beta",
    schedule: { kind: "daily", time: "09:00" },
    enabled: true,
    worktree: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    nextRunAt: null,
  };

  function runOf(overrides: Partial<AutomationRun>): AutomationRun {
    const finished = new Date(Date.now() - 5 * 60_000).toISOString();
    return {
      id: "run",
      automationId: "auto-1",
      status: "completed",
      startedAt: finished,
      finishedAt: finished,
      exitCode: 0,
      output: "",
      error: "",
      ...overrides,
    };
  }

  function bridge(runs: AutomationRun[]): AutomationDesktopBridge {
    return {
      list: async () => [nightly],
      listRuns: async () => runs,
      create: vi.fn(),
      updateEnabled: vi.fn(),
      delete: vi.fn(),
      runNow: vi.fn(),
    };
  }

  it("shows finished runs as inbox rows whose output unfolds in place", async () => {
    await mount(
      createElement(InboxView, {
        sessions: [],
        projects: [],
        transcripts: {},
        automations: bridge([
          runOf({ id: "bad", status: "failed", error: "gjc exited 1", output: "partial" }),
          runOf({ id: "ok", status: "completed", output: "모두 통과" }),
        ]),
        onOpenSession: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    await vi.waitFor(() => expect(sectionRows("failed")).toEqual(["야간 점검"]));
    expect(sectionRows("completed")).toEqual(["야간 점검"]);
    const failedRow = inbox()!.querySelector<HTMLElement>('[data-section="failed"] .inbox-row')!;
    expect(failedRow.querySelector(".inbox-row__preview")?.textContent).toBe("gjc exited 1");
    expect(
      failedRow.closest(".inbox-group")?.querySelector("header span")?.textContent,
    ).toBe("beta");

    const button = failedRow.querySelector<HTMLButtonElement>("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button.click());
    expect(failedRow.querySelector(".inbox-row__output")?.textContent).toBe(
      "gjc exited 1\n\npartial",
    );
  });

  it("renders sessions alone when there is no automation bridge", async () => {
    await mount(
      createElement(InboxView, {
        sessions: [session({ id: "w", title: "대기", status: "waiting" })],
        projects: [],
        transcripts: {},
        onOpenSession: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await vi.waitFor(() => expect(sectionRows("waiting")).toEqual(["대기"]));
    expect(inbox()!.querySelectorAll('[data-kind="automation-run"]')).toHaveLength(0);
  });
});

describe("InboxView project groups", () => {
  function waiting(project: string, count: number, startAt = 0): AgentSession[] {
    return Array.from({ length: count }, (_, index) =>
      session({
        id: `${project}-${index}`,
        title: `${project} 대기 ${index}`,
        status: "waiting",
        workspace: `/work/${project}`,
        updatedAtMs: 1_000_000 - startAt - index,
      }),
    );
  }

  function groupBox(project: string): HTMLElement {
    const box = inbox()!.querySelector<HTMLElement>(
      `[data-section="waiting"] [data-project="${project}"]`,
    );
    if (!box) throw new Error(`no group for ${project}`);
    return box;
  }

  function moreButton(scope: ParentNode, text: string): HTMLButtonElement {
    const button = [...scope.querySelectorAll<HTMLButtonElement>(".inbox-more")].find(
      (node) => node.textContent === text,
    );
    if (!button) throw new Error(`no fold button "${text}"`);
    return button;
  }

  async function mountView(sessions: AgentSession[], onOpenSession = vi.fn()) {
    await mount(
      createElement(InboxView, {
        sessions,
        projects: [],
        transcripts: {},
        onOpenSession,
        onClose: vi.fn(),
      }),
    );
    await vi.waitFor(() => expect(inbox()).not.toBeNull());
  }

  it("groups a section by project with the count on the header and folds past three rows", async () => {
    await mountView([...waiting("alpha", 5), ...waiting("beta", 2, 100)]);

    const alpha = groupBox("alpha");
    expect(alpha.querySelector("header span")?.textContent).toBe("alpha");
    // The header counts the folded rows too.
    expect(alpha.querySelector("header small")?.textContent).toBe("5");
    expect(sectionRows("waiting")).toHaveLength(5);
    expect(alpha.querySelectorAll(".inbox-row")).toHaveLength(3);
    expect(groupBox("beta").querySelectorAll(".inbox-row")).toHaveLength(2);
    expect(groupBox("beta").querySelector(".inbox-more")).toBeNull();
    // The section header and the view's total count everything.
    expect(inbox()!.querySelector('[data-section="waiting"] > header small')?.textContent).toBe("7");
    expect(inbox()!.querySelector(".inbox-view__header small")?.textContent).toContain("7");

    await act(async () => moreButton(alpha, "2개 더 보기").click());
    expect(alpha.querySelectorAll(".inbox-row")).toHaveLength(5);
    expect(alpha.querySelector(".inbox-more")).toBeNull();
    // Opening one group leaves the others alone.
    expect(groupBox("beta").querySelectorAll(".inbox-row")).toHaveLength(2);
  });

  it("shows only the first three projects of a section and opens the rest in place", async () => {
    const sessions = ["a", "b", "c", "d", "e"].flatMap((project, index) =>
      waiting(project, 1, index * 10),
    );
    await mountView(sessions);

    const waitingSection = inbox()!.querySelector<HTMLElement>('[data-section="waiting"]')!;
    const names = () =>
      [...waitingSection.querySelectorAll(".inbox-group > header span")].map(
        (node) => node.textContent,
      );
    expect(names()).toEqual(["a", "b", "c"]);
    // Folded projects still count: five rows, five on the section header.
    expect(waitingSection.querySelector(":scope > header small")?.textContent).toBe("5");

    await act(async () => moreButton(waitingSection, "프로젝트 2개 더 보기").click());
    expect(names()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("keeps two projects with one name apart, and opens one's fold without the other's", async () => {
    const a = waiting("app", 5).map((item) => ({ ...item, id: `a-${item.id}`, workspace: "/work/client-a/app" }));
    const b = waiting("app", 5, 100).map((item) => ({ ...item, id: `b-${item.id}`, workspace: "/work/client-b/app" }));
    await mountView([...a, ...b]);

    const boxes = () => [...inbox()!.querySelectorAll<HTMLElement>('[data-section="waiting"] .inbox-group')];
    expect(boxes().map((box) => box.querySelector("header span")?.textContent)).toEqual(["app", "app"]);
    // told apart by their paths, which the name's tooltip carries
    expect(boxes().map((box) => box.querySelector("header span")?.getAttribute("title"))).toEqual([
      "/work/client-a/app",
      "/work/client-b/app",
    ]);
    expect(boxes().map((box) => box.querySelectorAll(".inbox-row").length)).toEqual([3, 3]);

    await act(async () => moreButton(boxes()[0]!, "2개 더 보기").click());
    expect(boxes().map((box) => box.querySelectorAll(".inbox-row").length)).toEqual([5, 3]);
  });

  it("keeps a row's click opening its session after the fold opens", async () => {
    const onOpenSession = vi.fn();
    await mountView(waiting("alpha", 4), onOpenSession);

    await act(async () => moreButton(groupBox("alpha"), "1개 더 보기").click());
    await act(async () => rowButton("alpha 대기 3").click());
    expect(onOpenSession).toHaveBeenCalledWith("alpha-3");
  });
});
