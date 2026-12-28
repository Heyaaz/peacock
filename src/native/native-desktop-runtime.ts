import { invoke } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import {
  announcesSessionActivity,
  type AgentControlPreferences,
  type AgentEvent,
  type AgentSession,
} from "../../shared/agent-contract";
import type { DesktopIntegrationPreferences } from "../../shared/desktop-integration";
import type { DirectoryCheck } from "./native-deep-link";
import {
  createTauriStatusSurface,
  desktopStatusRenderer,
  NativeDesktopIntegration,
  type TrackedSession,
} from "./native-desktop-status";
import {
  createSessionShortcutHub,
  nativeDirectoryCheck,
  startDesktopEvents,
  type DesktopEventOptions,
  type SessionShortcutHub,
} from "./native-desktop-events";
import {
  reportNoticeFailure,
  sendNotice,
  sessionActivityNotice,
  type DesktopNotice,
} from "./native-notifications";

const AWAY_MS = 60_000;
const PRESENCE_POLL_MS = 3000;
const INPUT_TOLERANCE_MS = 1000;
const PHONE_CATEGORIES: ReadonlySet<SessionActivityEvent["category"]> = new Set(["completed", "failed", "permission"]);

export type SessionActivityEvent = Extract<AgentEvent, { type: "session.activity" }>;

export interface DesktopRuntimeOptions {
  desktopIntegration: DesktopIntegrationPreferences;
  listSessions: () => Promise<readonly AgentSession[]>;
  getPreferences: () => Promise<Pick<AgentControlPreferences, "notificationPreferences" | "language">>;
  viewedSession: () => string | null;
  hasFocus: () => boolean;
  invokeNative?: typeof invoke;
  listenNative?: DesktopEventOptions["listenNative"];
  isDirectory?: DirectoryCheck;
  send?: (notice: DesktopNotice) => Promise<unknown>;
  onActivityAnnounced?: (event: SessionActivityEvent) => void;
  onError?: (error: unknown) => void;
  onNoticeFailure?: (error: unknown) => void;
}

export interface DesktopRuntime {
  integration: NativeDesktopIntegration;
  shortcuts: SessionShortcutHub;
  cycleEffort: Set<() => void>;
  abortRun: Set<() => void>;
  start(): Promise<UnlistenFn>;
  observe(event: AgentEvent): void;
  announce(event: SessionActivityEvent): Promise<void>;
  deliver(notice: DesktopNotice): Promise<void>;
  applyDesktopIntegration(preferences: DesktopIntegrationPreferences): void;
  refreshStatus(): void;
  tracked(sessionId: string): TrackedSession | undefined;
  dispose(): void;
}

export function createDesktopRuntime(options: DesktopRuntimeOptions): DesktopRuntime {
  const invokeNative = options.invokeNative ?? invoke;
  const onError =
    options.onError ?? ((error: unknown) => console.error("Desktop integration failed", error));
  const onNoticeFailure = options.onNoticeFailure ?? reportNoticeFailure;
  const send = options.send ?? ((notice: DesktopNotice) => sendNotice(notice, invokeNative));
  const shortcuts = createSessionShortcutHub();
  const cycleEffort = new Set<() => void>();
  const abortRun = new Set<() => void>();
  const render = desktopStatusRenderer(createTauriStatusSurface(invokeNative), onError);
  const integration = new NativeDesktopIntegration({
    preferences: options.desktopIntegration,
    preventSleep: (enabled) => invokeNative("native_desktop_prevent_sleep", { enabled }),
    onChange: render,
    onError,
  });

  const deliver = async (notice: DesktopNotice): Promise<void> => {
    try {
      await send(notice);
    } catch (error) {
      onNoticeFailure(error);
    }
  };

  const awaiting = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  const stopAwaiting = (sessionId: string): void => {
    clearTimeout(awaiting.get(sessionId)?.timer);
    awaiting.delete(sessionId);
  };

  const stillStands = async (event: SessionActivityEvent): Promise<boolean> => {
    const status = (await options.listSessions()).find((session) => session.id === event.sessionId)?.status;
    if (!status) return false;
    if (event.category === "permission") return status === "waiting";
    return status !== "running" && status !== "starting" && status !== "waiting";
  };

  const announceWhenAway = async (event: SessionActivityEvent): Promise<void> => {
    const entry: { timer?: ReturnType<typeof setTimeout> } = {};
    const since = Date.now();
    awaiting.set(event.sessionId, entry);
    const current = (): boolean => awaiting.get(event.sessionId) === entry;
    const check = async (): Promise<void> => {
      try {
        const presence = await invokeNative<{ idleMs?: unknown; locked?: unknown } | null>("native_desktop_presence");
        if (!current()) return;
        const elapsed = Date.now() - since;
        const idle = presence?.idleMs;
        if (presence?.locked !== true) {
          if (typeof idle !== "number" || !Number.isFinite(idle)) {
            stopAwaiting(event.sessionId);
            return;
          }
          const touched = idle + INPUT_TOLERANCE_MS < elapsed;
          if (touched && elapsed >= AWAY_MS) {
            stopAwaiting(event.sessionId);
            return;
          }
          if (touched || idle < AWAY_MS) {
            const wait = Math.min(PRESENCE_POLL_MS, touched ? AWAY_MS - elapsed : AWAY_MS - idle);
            entry.timer = setTimeout(() => void check(), Math.max(wait, 1));
            return;
          }
        }
        const stands = entry.timer === undefined || (await stillStands(event));
        if (!current()) return;
        stopAwaiting(event.sessionId);
        if (stands) options.onActivityAnnounced?.(event);
      } catch (error) {
        if (current()) stopAwaiting(event.sessionId);
        onError(error);
      }
    };
    await check();
  };

  const announce = async (event: SessionActivityEvent): Promise<void> => {
    try {
      const focused = options.hasFocus();
      const viewing = focused && options.viewedSession() === event.sessionId;
      const phoneOnly = viewing && PHONE_CATEGORIES.has(event.category);
      if (!phoneOnly && !announcesSessionActivity(event.category, focused, viewing)) return;
      const preferences = await options.getPreferences();
      const preference =
        preferences.notificationPreferences[event.category === "recovered" ? "message" : event.category];
      if (!preference.enabled) return;
      stopAwaiting(event.sessionId);
      if (phoneOnly) {
        await announceWhenAway(event);
        return;
      }
      options.onActivityAnnounced?.(event);
      const session = integration.session(event.sessionId);
      await send(
        sessionActivityNotice({
          event,
          ...(session ? { session } : {}),
          preference,
          language: preferences.language,
        }),
      );
    } catch (error) {
      onNoticeFailure(error);
    }
  };

  let deletedBeforeSeed: Set<string> | null = null;

  return {
    integration,
    shortcuts,
    cycleEffort,
    abortRun,
    async start() {
      const deleted = new Set<string>();
      deletedBeforeSeed = deleted;
      const seed = options
        .listSessions()
        .then((sessions) => {
          integration.seed(
            deleted.size === 0
              ? sessions
              : sessions.filter((session) => !deleted.has(session.id)),
          );
        })
        .catch((error) => {
          onError(error);
        })
        .finally(() => {
          if (deletedBeforeSeed === deleted) deletedBeforeSeed = null;
          render(integration.state());
        });
      const [, unlisten] = await Promise.all([
        seed,
        startDesktopEvents({
          handlers: {
            sessionShortcut: (shortcut) => shortcuts.publish(shortcut),
            cycleEffort: () => {
              for (const listener of [...cycleEffort]) listener();
            },
            abortRun: () => {
              for (const listener of [...abortRun]) listener();
            },
          },
          isDirectory: options.isDirectory ?? nativeDirectoryCheck(invokeNative),
          invokeNative,
          ...(options.listenNative ? { listenNative: options.listenNative } : {}),
          onError,
        }),
      ]);
      return unlisten;
    },
    observe(event) {
      if (event.type === "session.deleted") deletedBeforeSeed?.add(event.sessionId);
      integration.observe(event);
      if (event.type === "session.activity") void announce(event);
    },
    announce,
    deliver,
    applyDesktopIntegration(preferences) {
      integration.setPreferences(preferences);
    },
    refreshStatus() {
      render(integration.state());
    },
    tracked: (sessionId) => integration.session(sessionId),
    dispose() {
      for (const sessionId of [...awaiting.keys()]) stopAwaiting(sessionId);
      integration.dispose();
    },
  };
}
