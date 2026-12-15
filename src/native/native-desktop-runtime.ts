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

  const announce = async (event: SessionActivityEvent): Promise<void> => {
    try {
      const focused = options.hasFocus();
      const viewing = focused && options.viewedSession() === event.sessionId;
      if (!announcesSessionActivity(event.category, focused, viewing)) return;
      const preferences = await options.getPreferences();
      const preference =
        preferences.notificationPreferences[event.category === "recovered" ? "message" : event.category];
      if (!preference.enabled) return;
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

  return {
    integration,
    shortcuts,
    cycleEffort,
    abortRun,
    async start() {
      try {
        integration.seed(await options.listSessions());
      } catch (error) {
        onError(error);
      }
      render(integration.state());
      return startDesktopEvents({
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
      });
    },
    observe(event) {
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
      integration.dispose();
    },
  };
}
