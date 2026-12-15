import { invoke } from "@tauri-apps/api/core";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";
import {
  sessionAttentionGroup,
  summarizeSessionAttention,
  type DesktopIntegrationPreferences,
  type SessionAttention,
} from "../../shared/desktop-integration";
import { hostText } from "./native-host-text";

export type TrackedSession = Pick<
  AgentSession,
  | "id"
  | "title"
  | "workspace"
  | "worktree"
  | "status"
  | "phase"
  | "unread"
  | "updatedAtMs"
  | "runtime"
  | "agentKind"
>;

export interface DesktopIntegrationState {
  attention: SessionAttention;
  sessions: readonly TrackedSession[];
  preferences: DesktopIntegrationPreferences;
}

export type StatusMenuEntry =
  | { kind: "heading"; label: string }
  | { kind: "session"; label: string; sessionId: string }
  | { kind: "separator" }
  | { kind: "open-app"; label: string };

export interface StatusTray {
  title: string;
  tooltip: string;
  menu: readonly StatusMenuEntry[];
}

export interface DesktopStatusModel {
  tray: StatusTray | null;
  badge: string;
}

export interface DesktopStatusSurface {
  setTray(tray: StatusTray | null): Promise<void> | void;
  setBadge(badge: string): Promise<void> | void;
}

export const STATUS_MENU_LIMIT = 10;
const LABEL_LIMIT = 48;
const WORKING_MARK = "\u25B6\uFE0E";
const NEEDS_INPUT_MARK = "\u26A0\uFE0E";

export function desktopStatusModel(state: DesktopIntegrationState): DesktopStatusModel {
  const { attention, preferences } = state;
  const badgeCount = attention.needsInput + attention.unreadCompleted;
  return {
    tray: preferences.menuBarStatus ? statusTray(state) : null,
    badge: preferences.dockBadge && badgeCount > 0 ? String(badgeCount) : "",
  };
}

function statusTray(state: DesktopIntegrationState): StatusTray {
  const { working, needsInput } = state.attention;
  const title = [
    needsInput > 0 ? `${NEEDS_INPUT_MARK}${needsInput}` : "",
    working > 0 ? `${WORKING_MARK}${working}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const tooltip = [
    `${hostText("확인 필요")} ${needsInput}`,
    `${hostText("실행 중")} ${working}`,
  ].join(" · ");

  const newestFirst = [...state.sessions].sort(
    (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0),
  );
  const listed = [
    ...newestFirst.filter((session) => sessionAttentionGroup(session) === "needs-input"),
    ...newestFirst.filter((session) => sessionAttentionGroup(session) === "working"),
  ].slice(0, STATUS_MENU_LIMIT);

  const menu: StatusMenuEntry[] = [];
  for (const [group, heading] of [
    ["needs-input", "확인 필요"],
    ["working", "실행 중"],
  ] as const) {
    const sessions = listed.filter((session) => sessionAttentionGroup(session) === group);
    if (sessions.length === 0) continue;
    if (menu.length > 0) menu.push({ kind: "separator" });
    menu.push({ kind: "heading", label: hostText(heading) });
    for (const session of sessions)
      menu.push({ kind: "session", label: sessionLabel(session), sessionId: session.id });
  }
  if (menu.length === 0) menu.push({ kind: "heading", label: hostText("진행 중인 세션 없음") });
  menu.push({ kind: "separator" });
  menu.push({ kind: "open-app", label: hostText("Peacock 열기") });
  return { title, tooltip, menu };
}

function basename(value: string): string {
  return value.replace(/\/+$/u, "").split("/").pop() ?? "";
}

function sessionLabel(session: TrackedSession): string {
  const name = session.title.trim() || basename(session.workspace) || session.id;
  const short = name.length > LABEL_LIMIT ? `${name.slice(0, LABEL_LIMIT - 1)}…` : name;
  return session.status === "failed" ? `${short} (${hostText("실패")})` : short;
}

export function desktopStatusRenderer(
  surface: DesktopStatusSurface,
  onError: (error: unknown) => void = (error) => console.error("Desktop status update failed", error),
): (state: DesktopIntegrationState) => void {
  let renderedTray: string | undefined;
  let renderedBadge: string | undefined;
  const run = (operation: () => Promise<void> | void, forget: () => void): void => {
    try {
      void Promise.resolve(operation()).catch((error: unknown) => {
        forget();
        onError(error);
      });
    } catch (error) {
      forget();
      onError(error);
    }
  };
  return (state) => {
    const model = desktopStatusModel(state);
    const tray = JSON.stringify(model.tray);
    if (tray !== renderedTray) {
      renderedTray = tray;
      run(
        () => surface.setTray(model.tray),
        () => {
          if (renderedTray === tray) renderedTray = undefined;
        },
      );
    }
    if (model.badge !== renderedBadge) {
      const badge = model.badge;
      renderedBadge = badge;
      run(
        () => surface.setBadge(badge),
        () => {
          if (renderedBadge === badge) renderedBadge = undefined;
        },
      );
    }
  };
}

export function createTauriStatusSurface(invokeNative: typeof invoke = invoke): DesktopStatusSurface {
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (operation: () => Promise<unknown>): Promise<void> => {
    const next = chain.then(operation, operation).then(() => undefined);
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    setTray: (tray) => enqueue(() => invokeNative("native_desktop_set_tray", { tray })),
    setBadge: (badge) => enqueue(() => invokeNative("native_desktop_set_badge", { badge })),
  };
}

export interface NativeDesktopIntegrationOptions {
  preferences: DesktopIntegrationPreferences;
  preventSleep: (enabled: boolean) => Promise<unknown> | void;
  onChange?: (state: DesktopIntegrationState) => void;
  onError?: (error: unknown) => void;
}

export class NativeDesktopIntegration {
  private readonly sessions = new Map<string, TrackedSession>();
  private readonly options: NativeDesktopIntegrationOptions;
  private preferences: DesktopIntegrationPreferences;
  private blocking = false;
  private disposed = false;

  constructor(options: NativeDesktopIntegrationOptions) {
    this.options = options;
    this.preferences = options.preferences;
  }

  seed(sessions: readonly AgentSession[]): void {
    for (const session of sessions)
      if (!this.sessions.has(session.id)) this.sessions.set(session.id, track(session));
    this.reconcile();
  }

  observe(event: AgentEvent): void {
    if (event.type === "session.created" || event.type === "session.updated") {
      this.sessions.set(event.session.id, track(event.session));
    } else if (event.type === "session.deleted") {
      this.sessions.delete(event.sessionId);
    } else if (event.type === "session.activity") {
      const current = this.sessions.get(event.sessionId);
      if (!current || current.unread === event.unread) return;
      this.sessions.set(event.sessionId, { ...current, unread: event.unread });
    } else {
      return;
    }
    this.reconcile();
  }

  setPreferences(preferences: DesktopIntegrationPreferences): void {
    this.preferences = preferences;
    this.reconcile();
  }

  state(): DesktopIntegrationState {
    return {
      attention: summarizeSessionAttention(this.sessions.values()),
      sessions: [...this.sessions.values()],
      preferences: this.preferences,
    };
  }

  session(sessionId: string): TrackedSession | undefined {
    return this.sessions.get(sessionId);
  }

  preventingSleep(): boolean {
    return this.blocking;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.blocking) this.applyPower(false);
  }

  private reconcile(): void {
    if (this.disposed) return;
    const state = this.state();
    const wantBlocker = this.preferences.preventSleep && state.attention.working > 0;
    if (wantBlocker !== this.blocking) this.applyPower(wantBlocker);
    this.options.onChange?.(state);
  }

  private applyPower(enabled: boolean): void {
    this.blocking = enabled;
    const failed = (error: unknown): void => {
      if (this.blocking === enabled) this.blocking = !enabled;
      (this.options.onError ?? ((cause) => console.error("Sleep prevention failed", cause)))(error);
    };
    try {
      void Promise.resolve(this.options.preventSleep(enabled)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}

function track(session: AgentSession): TrackedSession {
  return {
    id: session.id,
    title: session.title,
    workspace: session.workspace,
    worktree: session.worktree,
    status: session.status,
    phase: session.phase,
    unread: session.unread,
    updatedAtMs: session.updatedAtMs,
    runtime: session.runtime,
    ...(session.agentKind ? { agentKind: session.agentKind } : {}),
  };
}
