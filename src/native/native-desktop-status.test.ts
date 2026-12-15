import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract";
import {
  DEFAULT_DESKTOP_INTEGRATION,
  type DesktopIntegrationPreferences,
} from "../../shared/desktop-integration";
import {
  createTauriStatusSurface,
  desktopStatusModel,
  desktopStatusRenderer,
  NativeDesktopIntegration,
  STATUS_MENU_LIMIT,
  type DesktopIntegrationState,
  type StatusTray,
} from "./native-desktop-status";
import { setHostLanguage } from "./native-host-text";

afterEach(() => setHostLanguage("ko"));

function session(id: string, patch: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    title: id,
    subtitle: "",
    workspace: "/repo",
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 0,
    pinned: false,
    unread: false,
    accent: "#000",
    ownership: "gajae",
    attachment: "attached",
    ...patch,
  };
}

function integrationOf(
  preferences: Partial<DesktopIntegrationPreferences> = {},
  preventSleep: (enabled: boolean) => Promise<unknown> | void = () => undefined,
  onError?: (error: unknown) => void,
): NativeDesktopIntegration {
  return new NativeDesktopIntegration({
    preferences: { ...DEFAULT_DESKTOP_INTEGRATION, ...preferences },
    preventSleep,
    ...(onError ? { onError } : {}),
  });
}

function stateOf(
  sessions: AgentSession[],
  preferences: Partial<DesktopIntegrationPreferences> = {},
): DesktopIntegrationState {
  const integration = integrationOf(preferences);
  integration.seed(sessions);
  return integration.state();
}

function labels(tray: StatusTray | null): string[] {
  return (tray?.menu ?? []).map((entry) => (entry.kind === "separator" ? "---" : entry.label));
}

describe("desktopStatusModel", () => {
  it("lists sessions that need the user before working ones, newest first", () => {
    const model = desktopStatusModel(
      stateOf([
        session("old-run", { status: "running", updatedAtMs: 1 }),
        session("new-run", { status: "running", updatedAtMs: 5 }),
        session("approval", { status: "waiting", updatedAtMs: 2 }),
        session("broken", { status: "failed", updatedAtMs: 3 }),
        session("done", { unread: true, updatedAtMs: 9 }),
      ]),
    );
    expect(model.tray?.title).toBe("\u26A0\uFE0E2 \u25B6\uFE0E2");
    expect(model.tray?.tooltip).toBe("확인 필요 2 · 실행 중 2");
    expect(labels(model.tray)).toEqual([
      "확인 필요",
      "broken (실패)",
      "approval",
      "---",
      "실행 중",
      "new-run",
      "old-run",
      "---",
      "Peacock 열기",
    ]);
    expect(model.badge).toBe("3");
  });

  it("opens the session each row names", () => {
    const tray = desktopStatusModel(
      stateOf([session("abc", { status: "waiting", title: "Fix login" })]),
    ).tray;
    expect(tray?.menu).toContainEqual({ kind: "session", label: "Fix login", sessionId: "abc" });
  });

  it("caps the menu but keeps every session in the title", () => {
    const sessions = Array.from({ length: STATUS_MENU_LIMIT + 3 }, (_, index) =>
      session(`s${index}`, { status: "running", updatedAtMs: index }),
    );
    const tray = desktopStatusModel(stateOf(sessions)).tray;
    const rows = tray?.menu.filter((entry) => entry.kind === "session") ?? [];
    expect(rows).toHaveLength(STATUS_MENU_LIMIT);
    expect(rows[0]).toMatchObject({ sessionId: `s${STATUS_MENU_LIMIT + 2}` });
    expect(tray?.title).toBe(`\u25B6\uFE0E${STATUS_MENU_LIMIT + 3}`);
  });

  it("shows an empty icon title and clears the badge when nothing is going on", () => {
    const model = desktopStatusModel(stateOf([session("a")]));
    expect(model.tray?.title).toBe("");
    expect(labels(model.tray)).toEqual(["진행 중인 세션 없음", "---", "Peacock 열기"]);
    expect(model.badge).toBe("");
  });

  it("falls back to the folder name for untitled sessions and truncates long titles", () => {
    const tray = desktopStatusModel(
      stateOf([
        session("a", { status: "running", title: " ", workspace: "/Users/me/project/" }),
        session("b", { status: "running", title: "x".repeat(80), updatedAtMs: 4 }),
      ]),
    ).tray;
    const rows = tray?.menu.filter((entry) => entry.kind === "session") ?? [];
    expect(rows.map((entry) => entry.label)).toEqual([`${"x".repeat(47)}…`, "project"]);
  });

  it("switches off the tray and the badge independently", () => {
    const sessions = [session("a", { status: "waiting" })];
    expect(desktopStatusModel(stateOf(sessions, { menuBarStatus: false }))).toEqual({
      tray: null,
      badge: "1",
    });
    expect(desktopStatusModel(stateOf(sessions, { dockBadge: false })).badge).toBe("");
  });

  it("translates the host text when the language is English", () => {
    setHostLanguage("en");
    const tray = desktopStatusModel(stateOf([session("a", { status: "waiting" })])).tray;
    expect(tray?.tooltip).toBe("Needs input 1 · Working 0");
    expect(labels(tray)).toEqual(["Needs input", "a", "---", "Open Peacock"]);
  });
});

describe("desktopStatusRenderer", () => {
  it("only pushes changes to the surface", async () => {
    const surface = { setTray: vi.fn(), setBadge: vi.fn() };
    const render = desktopStatusRenderer(surface);
    const sessions = [session("a", { status: "waiting" })];
    render(stateOf(sessions));
    render(stateOf(sessions));
    expect(surface.setTray).toHaveBeenCalledTimes(1);
    expect(surface.setBadge).toHaveBeenCalledTimes(1);
    expect(surface.setBadge).toHaveBeenCalledWith("1");
    render(stateOf([session("a", { status: "waiting" }), session("b", { status: "failed" })]));
    expect(surface.setTray).toHaveBeenCalledTimes(2);
    expect(surface.setBadge).toHaveBeenLastCalledWith("2");
    render(stateOf([session("a", { status: "waiting" }), session("b", { status: "failed" })], { menuBarStatus: false }));
    expect(surface.setTray).toHaveBeenLastCalledWith(null);
  });

  it("reports a failed update and retries it on the next state", async () => {
    const failures: unknown[] = [];
    const setTray = vi
      .fn<(tray: StatusTray | null) => Promise<void>>()
      .mockRejectedValueOnce(new Error("no status item"))
      .mockResolvedValue(undefined);
    const render = desktopStatusRenderer({ setTray, setBadge: vi.fn() }, (error) => failures.push(error));
    render(stateOf([]));
    await Promise.resolve();
    await Promise.resolve();
    expect(failures).toHaveLength(1);
    render(stateOf([]));
    expect(setTray).toHaveBeenCalledTimes(2);
  });
});

describe("createTauriStatusSurface", () => {
  it("sends tray and badge updates in order", async () => {
    const calls: string[] = [];
    const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push(`${command}:${JSON.stringify(args)}`);
      return undefined;
    });
    const surface = createTauriStatusSurface(invokeNative as never);
    await Promise.all([surface.setTray(null), surface.setBadge("4")]);
    expect(calls).toEqual([
      'native_desktop_set_tray:{"tray":null}',
      'native_desktop_set_badge:{"badge":"4"}',
    ]);
  });

  it("keeps later updates flowing after a failure", async () => {
    const invokeNative = vi
      .fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(undefined);
    const surface = createTauriStatusSurface(invokeNative as never);
    await expect(surface.setBadge("1")).rejects.toThrow("boom");
    await expect(surface.setBadge("2")).resolves.toBeUndefined();
  });
});

describe("NativeDesktopIntegration power", () => {
  it("holds the sleep blocker only while a session is working", () => {
    const power = vi.fn();
    const integration = integrationOf({}, power);
    integration.observe({ type: "session.created", session: session("a") });
    expect(power).not.toHaveBeenCalled();

    integration.observe({ type: "session.updated", session: session("a", { status: "running" }) });
    expect(integration.preventingSleep()).toBe(true);
    integration.observe({ type: "session.created", session: session("b", { status: "starting" }) });
    expect(power).toHaveBeenCalledTimes(1);
    expect(power).toHaveBeenLastCalledWith(true);

    integration.observe({ type: "session.updated", session: session("a") });
    expect(integration.preventingSleep()).toBe(true);
    integration.observe({ type: "session.deleted", sessionId: "b" });
    expect(integration.preventingSleep()).toBe(false);
    expect(power).toHaveBeenLastCalledWith(false);
  });

  it("counts compaction and background work as work even when the row reads idle", () => {
    const integration = integrationOf();
    integration.seed([session("a", { phase: "compacting" })]);
    expect(integration.preventingSleep()).toBe(true);
    integration.seed([session("b", { phase: "background" })]);
    expect(integration.state().attention.working).toBe(2);
  });

  it("releases at once when the preference is turned off and never takes it while off", () => {
    const power = vi.fn();
    const integration = integrationOf({}, power);
    integration.seed([session("a", { status: "running" })]);
    integration.setPreferences({ ...DEFAULT_DESKTOP_INTEGRATION, preventSleep: false });
    expect(integration.preventingSleep()).toBe(false);
    integration.observe({
      type: "session.updated",
      session: session("a", { status: "running", title: "renamed" }),
    });
    expect(power.mock.calls).toEqual([[true], [false]]);
  });

  it("reports a failed blocker and tries again on the next change", async () => {
    const failures: unknown[] = [];
    const power = vi
      .fn<(enabled: boolean) => Promise<void>>()
      .mockRejectedValueOnce(new Error("caffeinate missing"))
      .mockResolvedValue(undefined);
    const integration = integrationOf({}, power, (error) => failures.push(error));
    integration.seed([session("a", { status: "running" })]);
    await Promise.resolve();
    await Promise.resolve();
    expect(failures).toHaveLength(1);
    expect(integration.preventingSleep()).toBe(false);
    integration.observe({ type: "session.updated", session: session("a", { status: "running", title: "x" }) });
    expect(power).toHaveBeenCalledTimes(2);
    expect(integration.preventingSleep()).toBe(true);
  });

  it("releases the blocker on dispose and ignores later events", () => {
    const power = vi.fn();
    const integration = integrationOf({}, power);
    integration.seed([session("a", { status: "running" })]);
    integration.dispose();
    expect(power).toHaveBeenLastCalledWith(false);
    integration.observe({ type: "session.updated", session: session("a", { status: "running", title: "again" }) });
    expect(power).toHaveBeenCalledTimes(2);
  });

  it("tracks unread state from activity events and notifies observers", () => {
    const changes: DesktopIntegrationState[] = [];
    const integration = new NativeDesktopIntegration({
      preferences: DEFAULT_DESKTOP_INTEGRATION,
      preventSleep: () => undefined,
      onChange: (state) => changes.push(state),
    });
    integration.seed([session("a")]);
    integration.observe({
      type: "session.activity",
      sessionId: "a",
      category: "completed",
      title: "a",
      unread: true,
    } as never);
    expect(integration.state().attention.unreadCompleted).toBe(1);
    expect(integration.session("a")?.unread).toBe(true);
    expect(changes).toHaveLength(2);
  });
});
