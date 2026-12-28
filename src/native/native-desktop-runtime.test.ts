import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession, NotificationPreferences } from "../../shared/agent-contract";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/agent-contract";
import { DEFAULT_DESKTOP_INTEGRATION } from "../../shared/desktop-integration";
import type { SessionShortcut } from "../../shared/settings-ipc";
import { createDesktopRuntime, type DesktopRuntimeOptions, type SessionActivityEvent } from "./native-desktop-runtime";
import type { DesktopNotice } from "./native-notifications";

function session(id: string, patch: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    title: `Session ${id}`,
    workspace: "/work/${id}".replace("${id}", id),
    status: "idle",
    phase: "idle",
    unread: false,
    updatedAtMs: 1,
    runtime: "gjc-rpc",
    agentKind: "gjc",
    ...patch,
  } as unknown as AgentSession;
}

function activity(sessionId: string, category: SessionActivityEvent["category"], unread = true): SessionActivityEvent {
  return { type: "session.activity", sessionId, category, title: "Build", unread } as unknown as SessionActivityEvent;
}

function setup(overrides: Partial<DesktopRuntimeOptions> & { preferences?: NotificationPreferences } = {}) {
  const calls: { command: string; args: unknown }[] = [];
  let emit: ((payload: unknown) => void) | undefined;
  let stopped = false;
  const sent: DesktopNotice[] = [];
  const invokeNative = vi.fn(async (command: string, args?: unknown): Promise<unknown> => {
    calls.push({ command, args });
    if (command === "native_desktop_ready") return [];
    if (command === "native_path_info")
      return ((args as { paths: string[] }).paths ?? []).map((path) => ({ path, kind: path === "/work/dir" ? "dir" : "missing" }));
    return null;
  });
  const options: DesktopRuntimeOptions = {
    desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
    listSessions: async () => [],
    getPreferences: async () => ({
      notificationPreferences: overrides.preferences ?? DEFAULT_NOTIFICATION_PREFERENCES,
      language: "ko",
    }),
    viewedSession: () => null,
    hasFocus: () => false,
    invokeNative: invokeNative as never,
    listenNative: async (handler) => {
      emit = handler;
      return () => {
        stopped = true;
      };
    },
    send: async (notice) => {
      sent.push(notice);
    },
    onError: vi.fn(),
    onNoticeFailure: vi.fn(),
    ...overrides,
  };
  delete (options as { preferences?: unknown }).preferences;
  const runtime = createDesktopRuntime(options);
  return {
    runtime,
    calls,
    sent,
    options,
    emit: (payload: unknown) => emit?.(payload),
    stopped: () => stopped,
    commands: (name: string) => calls.filter((call) => call.command === name).map((call) => call.args),
  };
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

describe("desktop events", () => {
  it("replays events queued by the host, then follows live ones", async () => {
    const ctx = setup();
    const heard: SessionShortcut[] = [];
    ctx.runtime.shortcuts.subscribe((shortcut) => heard.push(shortcut));
    await ctx.runtime.start();
    ctx.emit({ type: "sessionShortcut", shortcut: { type: "select", index: 2 } });
    ctx.emit({ type: "sessionShortcut", shortcut: { type: "new" } });
    await flush();
    expect(heard).toEqual([{ type: "select", index: 2 }, { type: "new" }]);
    expect(ctx.commands("native_desktop_ready")).toHaveLength(1);
  });

  it("turns a deep link into the session shortcut it names", async () => {
    const ctx = setup();
    const heard: SessionShortcut[] = [];
    ctx.runtime.shortcuts.subscribe((shortcut) => heard.push(shortcut));
    await ctx.runtime.start();
    ctx.emit({ type: "deepLink", url: "peacock://session/abc" });
    ctx.emit({ type: "deepLink", url: "peacock://new?path=/work/dir&prompt=hi" });
    await flush();
    expect(heard[0]).toEqual({ type: "open", sessionId: "abc" });
    expect(heard[1]).toMatchObject({ type: "new", prefill: { workspace: "/work/dir", prompt: "hi" } });
  });

  it("holds shortcuts until the first listener, like the Electron preload", async () => {
    const ctx = setup();
    await ctx.runtime.start();
    ctx.emit({ type: "sessionShortcut", shortcut: { type: "inbox" } });
    await flush();
    const heard: SessionShortcut[] = [];
    ctx.runtime.shortcuts.subscribe((shortcut) => heard.push(shortcut));
    expect(heard).toEqual([{ type: "inbox" }]);
  });

  it("calls every registered effort and abort listener from the menu", async () => {
    const ctx = setup();
    const effort = vi.fn();
    const abort = vi.fn();
    const abortTwo = vi.fn();
    ctx.runtime.cycleEffort.add(effort);
    ctx.runtime.abortRun.add(abort);
    ctx.runtime.abortRun.add(abortTwo);
    await ctx.runtime.start();
    ctx.emit({ type: "cycleEffort" });
    ctx.emit({ type: "abortRun" });
    ctx.emit({ type: "abortRun" });
    await flush();
    expect(effort).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(2);
    expect(abortTwo).toHaveBeenCalledTimes(2);
  });

  it("ignores events it does not understand and reports a failing handler", async () => {
    const ctx = setup();
    ctx.runtime.cycleEffort.add(() => {
      throw new Error("handler broke");
    });
    await ctx.runtime.start();
    ctx.emit({ type: "unknown" });
    ctx.emit({ type: "cycleEffort" });
    await flush();
    expect(ctx.options.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "handler broke" }));
  });

  it("stops listening when the returned handle is called", async () => {
    const ctx = setup();
    const stop = await ctx.runtime.start();
    stop();
    expect(ctx.stopped()).toBe(true);
  });
});

describe("status surface", () => {
  it("shows the working and waiting sessions in the menu bar and the dock badge", async () => {
    const ctx = setup({
      listSessions: async () => [
        session("a", { status: "running", phase: "running" }),
        session("b", { status: "waiting", phase: "idle" }),
        session("c", { status: "idle", phase: "idle", unread: true }),
      ],
    });
    await ctx.runtime.start();
    await flush();
    const tray = ctx.commands("native_desktop_set_tray").at(-1) as { tray: { title: string; menu: { kind: string; sessionId?: string }[] } };
    expect(tray.tray.title).toContain("1");
    expect(tray.tray.menu.filter((entry) => entry.kind === "session").map((entry) => entry.sessionId)).toEqual(["b", "a"]);
    expect(ctx.commands("native_desktop_set_badge").at(-1)).toEqual({ badge: "2" });
  });

  it("follows session events and preference changes", async () => {
    const ctx = setup({ listSessions: async () => [session("a", { status: "running", phase: "running" })] });
    await ctx.runtime.start();
    ctx.runtime.applyDesktopIntegration({ ...DEFAULT_DESKTOP_INTEGRATION, menuBarStatus: false, dockBadge: false });
    await flush();
    expect(ctx.commands("native_desktop_set_tray").at(-1)).toEqual({ tray: null });
    ctx.runtime.applyDesktopIntegration(DEFAULT_DESKTOP_INTEGRATION);
    ctx.runtime.observe({ type: "session.deleted", sessionId: "a" } as AgentEvent);
    await flush();
    const last = ctx.commands("native_desktop_set_tray").at(-1) as { tray: { menu: { kind: string; label?: string }[] } };
    expect(last.tray.menu[0]).toMatchObject({ kind: "heading", label: "진행 중인 세션 없음" });
  });

  it("holds the sleep blocker only while a session works and the setting is on", async () => {
    const ctx = setup({ listSessions: async () => [session("a", { status: "running", phase: "running" })] });
    await ctx.runtime.start();
    await flush();
    expect(ctx.commands("native_desktop_prevent_sleep")).toEqual([{ enabled: true }]);
    ctx.runtime.observe({ type: "session.updated", session: session("a", { status: "idle", phase: "idle" }) } as AgentEvent);
    await flush();
    expect(ctx.commands("native_desktop_prevent_sleep")).toEqual([{ enabled: true }, { enabled: false }]);
    ctx.runtime.applyDesktopIntegration({ ...DEFAULT_DESKTOP_INTEGRATION, preventSleep: false });
    ctx.runtime.observe({ type: "session.updated", session: session("a", { status: "running", phase: "running" }) } as AgentEvent);
    await flush();
    expect(ctx.commands("native_desktop_prevent_sleep")).toHaveLength(2);
  });

  it("reports a failing native status call and keeps going", async () => {
    const onError = vi.fn();
    const ctx = setup({
      onError,
      listSessions: async () => [session("a", { status: "running", phase: "running" })],
      invokeNative: (async (command: string) => {
        if (command === "native_desktop_set_badge") throw new Error("dock unavailable");
        if (command === "native_desktop_ready") return [];
        return null;
      }) as never,
    });
    await ctx.runtime.start();
    await flush();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "dock unavailable" }));
  });

  it("reports a failed session listing and still starts listening", async () => {
    const onError = vi.fn();
    const ctx = setup({
      onError,
      listSessions: async () => {
        throw new Error("sessions unavailable");
      },
    });
    await ctx.runtime.start();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "sessions unavailable" }));
    expect(ctx.commands("native_desktop_ready")).toHaveLength(1);
  });
});

describe("phone notifications for the session on screen", () => {
  const MINUTE = 60_000;
  const SECOND = 1000;
  function away(
    presence: () => unknown,
    rows: () => AgentSession[] = () => [session("a")],
    preferences?: NotificationPreferences,
  ) {
    const onActivityAnnounced = vi.fn();
    const ctx = setup({
      hasFocus: () => true,
      viewedSession: () => "a",
      listSessions: async () => rows(),
      onActivityAnnounced,
      ...(preferences ? { preferences } : {}),
      invokeNative: (async (command: string) => (command === "native_desktop_presence" ? presence() : null)) as never,
    });
    return { ...ctx, onActivityAnnounced };
  }
  function untouched(before = 0): () => unknown {
    const start = Date.now();
    return () => ({ idleMs: before + Date.now() - start, locked: false });
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [MINUTE - 1, 0],
    [MINUTE, 1],
    [MINUTE + 1, 1],
  ])("with %i ms of idle time sends %i at once, without a Mac notice", async (idleMs, count) => {
    const ctx = away(() => ({ idleMs, locked: false }));
    await ctx.runtime.announce(activity("a", "completed"));
    expect(ctx.onActivityAnnounced).toHaveBeenCalledTimes(count);
    expect(ctx.sent).toEqual([]);
    ctx.runtime.dispose();
  });

  it("goes out at once while the screen is locked", async () => {
    const ctx = away(() => ({ idleMs: 0, locked: true }));
    await ctx.runtime.announce(activity("a", "completed"));
    expect(ctx.onActivityAnnounced).toHaveBeenCalledTimes(1);
    expect(ctx.sent).toEqual([]);
  });

  it("goes out once when a minute passes without input", async () => {
    const ctx = away(untouched(20 * SECOND));
    await ctx.runtime.announce(activity("a", "completed"));
    await vi.advanceTimersByTimeAsync(39 * SECOND);
    expect(ctx.onActivityAnnounced).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(ctx.onActivityAnnounced).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(ctx.onActivityAnnounced).toHaveBeenCalledTimes(1);
    expect(ctx.sent).toEqual([]);
  });

  it("goes out soon after the user locks the screen, although locking it was input", async () => {
    let touched = Date.now();
    let locked = false;
    const ctx = away(() => ({ idleMs: Date.now() - touched, locked }));
    await ctx.runtime.announce(activity("a", "completed"));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    touched = Date.now();
    await vi.advanceTimersByTimeAsync(7 * SECOND);
    touched = Date.now();
    locked = true;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(ctx.onActivityAnnounced).toHaveBeenCalledTimes(1);
  });

  it("is dropped when the user keeps using the Mac after the event", async () => {
    let touched = Date.now();
    const ctx = away(() => ({ idleMs: Date.now() - touched, locked: false }));
    await ctx.runtime.announce(activity("a", "completed"));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    touched = Date.now();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(ctx.onActivityAnnounced).not.toHaveBeenCalled();
  });

  it("is dropped when the approval was answered or the session works again or is gone", async () => {
    for (const [category, rows] of [
      ["permission", [session("a", { status: "running" })]],
      ["completed", [session("a", { status: "running" })]],
      ["completed", []],
    ] as const) {
      const ctx = away(untouched(), () => [...rows]);
      await ctx.runtime.announce(activity("a", category));
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(ctx.onActivityAnnounced).not.toHaveBeenCalled();
    }
  });

  it("sends an approval that is still waiting, and only the latest event of a session", async () => {
    const ctx = away(untouched(), () => [session("a", { status: "waiting" })]);
    await ctx.runtime.announce(activity("a", "completed"));
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    await ctx.runtime.announce(activity("a", "permission"));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(ctx.onActivityAnnounced.mock.calls.map(([event]) => event.category)).toEqual(["permission"]);
  });

  it("stays quiet for a disabled category, an unknown presence and after dispose", async () => {
    const off = away(() => ({ idleMs: 9 * MINUTE, locked: true }), undefined, {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      completed: { ...DEFAULT_NOTIFICATION_PREFERENCES.completed, enabled: false },
    });
    await off.runtime.announce(activity("a", "completed"));
    expect(off.onActivityAnnounced).not.toHaveBeenCalled();
    const unknown = away(() => ({ idleMs: null, locked: false }));
    await unknown.runtime.announce(activity("a", "completed"));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(unknown.onActivityAnnounced).not.toHaveBeenCalled();
    const closed = away(untouched());
    await closed.runtime.announce(activity("a", "completed"));
    closed.runtime.dispose();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(closed.onActivityAnnounced).not.toHaveBeenCalled();
  });
});

describe("session notifications", () => {
  it("announces a finished session in the background with the agent's name and a click target", async () => {
    const ctx = setup({ listSessions: async () => [session("a", { status: "idle", phase: "idle" })] });
    await ctx.runtime.start();
    await ctx.runtime.announce(activity("a", "completed"));
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toMatchObject({
      title: "GJC",
      body: "Build: 작업을 마쳤습니다.",
      action: { kind: "session", sessionId: "a" },
    });
  });

  it("does not announce a session the user is looking at", async () => {
    const ctx = setup({ hasFocus: () => true, viewedSession: () => "a" });
    await ctx.runtime.announce(activity("a", "completed"));
    await ctx.runtime.announce(activity("a", "permission"));
    expect(ctx.sent).toEqual([]);
    await ctx.runtime.announce(activity("b", "completed"));
    expect(ctx.sent).toHaveLength(1);
  });

  it("only announces messages while the window is unfocused", async () => {
    const focused = setup({ hasFocus: () => true });
    await focused.runtime.announce(activity("a", "message"));
    expect(focused.sent).toEqual([]);
    const away = setup({ hasFocus: () => false });
    await away.runtime.announce(activity("a", "recovered"));
    expect(away.sent).toHaveLength(1);
  });

  it("respects a disabled category and passes the sound choice through", async () => {
    const disabled = setup({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        completed: { ...DEFAULT_NOTIFICATION_PREFERENCES.completed, enabled: false },
      },
    });
    await disabled.runtime.announce(activity("a", "completed"));
    expect(disabled.sent).toEqual([]);
    const onActivityAnnounced = vi.fn();
    const sounded = setup({
      onActivityAnnounced,
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        failed: { enabled: true, sound: "Glass" },
      } as NotificationPreferences,
    });
    await sounded.runtime.announce(activity("a", "failed"));
    expect(sounded.sent[0]).toMatchObject({ silent: false, sound: "Glass" });
    expect(onActivityAnnounced).toHaveBeenCalledTimes(1);
  });

  it("reports a delivery failure instead of swallowing it", async () => {
    const onNoticeFailure = vi.fn();
    const ctx = setup({
      onNoticeFailure,
      send: async () => {
        throw new Error("알림 권한이 꺼져 있습니다.");
      },
    });
    await ctx.runtime.announce(activity("a", "completed"));
    expect(onNoticeFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "알림 권한이 꺼져 있습니다." }));
    await ctx.runtime.deliver({ title: "t", body: "b" });
    expect(onNoticeFailure).toHaveBeenCalledTimes(2);
  });

  it("reports a failure to read the preferences", async () => {
    const onNoticeFailure = vi.fn();
    const ctx = setup({
      onNoticeFailure,
      getPreferences: async () => {
        throw new Error("preferences unreadable");
      },
    });
    await ctx.runtime.announce(activity("a", "completed"));
    expect(onNoticeFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "preferences unreadable" }));
    expect(ctx.sent).toEqual([]);
  });

  it("announces activity events that arrive through observe", async () => {
    const ctx = setup();
    ctx.runtime.observe(activity("a", "failed"));
    await flush();
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toMatchObject({ body: "Build: 오류로 멈췄습니다." });
  });

  it("sends through the native notification command by default", async () => {
    const ctx = setup({ send: undefined });
    await ctx.runtime.deliver({ title: "PR watch", body: "CI", action: { kind: "inbox" } });
    expect(ctx.commands("native_notify_send")).toEqual([
      { request: { title: "PR watch", body: "CI", action: { kind: "inbox" } } },
    ]);
  });
});
