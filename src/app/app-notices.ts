/**
 * The two kinds of notice along the bottom of the window: what an action that went wrong says, and
 * what the app only wants to mention.
 *
 * Adapted from OpenBot's toasts (MIT, CopilotKit/openbot, app/src/components/ui/toast.tsx): an error
 * stays until the person closes it, and an announcement goes by itself. An error is often the only
 * place the person learns why something did not happen (a worktree that was kept, a session that
 * could not start), and somebody who looked away, or reads slowly, would have missed it
 * (WCAG 2.2.1, Timing Adjustable). An announcement only repeats what the screen already shows.
 */

import { t } from "../i18n";
import type { CenterView } from "./shell-model";

export type AppNoticeKind = "error" | "info";

/** How long an announcement stays: what every message had before errors were told apart. */
export const NOTICE_LIFETIME_MS = 4_500;

/**
 * How a screen reader is told: an error interrupts (`alert`), an announcement waits for a pause
 * (`status`).
 */
export function noticeRole(kind: AppNoticeKind): "alert" | "status" {
  return kind === "error" ? "alert" : "status";
}

/**
 * Messages that arrive as errors (thrown by a backend, caught and shown by one of the shell's forty
 * handlers) but only say that something is not offered here. They are told apart by their words when
 * they are shown, so none of those handlers has to know: a remote client asking for what only the
 * desktop app does gets an announcement that goes by itself, not a red error that stays.
 *
 * Korean source text, as `t()` takes it. remote-agent-backend.test.ts holds the backend's own message
 * to this list.
 */
const ADVISORY_SOURCES = ["이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다."] as const;

/** Whether an error's words only tell the person something is not offered here, in either language. */
export function isAdvisoryMessage(message: string): boolean {
  return ADVISORY_SOURCES.some((source) => message === source || message === t(source));
}

export interface RoutedMessages {
  /** What stays until it is closed. */
  error: string;
  /** What goes by itself. An advisory error takes this place while no announcement holds it. */
  notice: string;
  /**
   * The announcement shown is the error's own, so closing it closes the error, and its time starts
   * now. An advisory error that has to wait for the announcement ahead of it is not shown yet, and
   * its time has not started: it is shown in full once that one has gone.
   */
  noticeIsError: boolean;
}

/** What the bottom notices show for the shell's error and announcement. */
export function routeAppMessages(error: string, notice: string): RoutedMessages {
  if (error === "" || !isAdvisoryMessage(error)) return { error, notice, noticeIsError: false };
  return { error: "", notice: notice || error, noticeIsError: notice === "" };
}

/**
 * Where the notices are drawn. Always inside the column the person is working in, never at the
 * window's middle: a side panel (the in-app browser is a native view, which is drawn over everything
 * in the page) must not cover the button that closes an error that stays.
 *
 * - `composer`: over the composer, in a conversation.
 * - `pane`: at the bottom of a terminal, which has no composer and its own side panels: a terminal
 *   session's, or a conversation's terminal view, which has the browser beside it just the same.
 * - `inline`: in the empty screen's own column, which has a browser beside it when one is open.
 * - `column`: at the bottom of the main column of every other screen, which has no side panels.
 */
export type ToastPlacement = "composer" | "pane" | "inline" | "column";

/**
 * The placement for what the shell is showing. This follows the shell's own choice of screen
 * (the chain in `App`'s return): the first case that holds there is the first that holds here.
 */
export function appToastPlacement(view: {
  gjcOffline: boolean;
  centerView: CenterView;
  /** The parallel comparison can be drawn: a group is open and its bridge is there. */
  parallelShown: boolean;
  /** The repository screen can be drawn: a project is active. */
  repositoryShown: boolean;
  terminalSession: boolean;
  selectedSession: boolean;
  /** Which of a conversation's two views is on screen. */
  surface: "chat" | "terminal";
}): ToastPlacement {
  if (view.gjcOffline) return "column";
  if (view.centerView === "inbox") return "column";
  if (view.centerView === "parallel" && view.parallelShown) return "column";
  if (view.centerView === "projects") return "column";
  if (view.centerView === "repository" && view.repositoryShown) return "column";
  if (view.terminalSession) return "pane";
  // the conversation is hidden while its terminal view is up, and so is the composer in it
  if (view.selectedSession) return view.surface === "terminal" ? "pane" : "composer";
  return "inline";
}
