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

export const NOTICE_LIFETIME_MS = 4_500;

export function noticeRole(kind: AppNoticeKind): "alert" | "status" {
  return kind === "error" ? "alert" : "status";
}

const ADVISORY_SOURCES = ["이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다."] as const;

export function isAdvisoryMessage(message: string): boolean {
  return ADVISORY_SOURCES.some((source) => message === source || message === t(source));
}

export interface RoutedMessages {
  error: string;
  notice: string;
  noticeIsError: boolean;
}

export function routeAppMessages(error: string, notice: string): RoutedMessages {
  if (error === "" || !isAdvisoryMessage(error)) return { error, notice, noticeIsError: false };
  return { error: "", notice: notice || error, noticeIsError: notice === "" };
}

export type ToastPlacement = "composer" | "pane" | "inline" | "column";

export function appToastPlacement(view: {
  gjcOffline: boolean;
  centerView: CenterView;
  parallelShown: boolean;
  repositoryShown: boolean;
  terminalSession: boolean;
  selectedSession: boolean;
  surface: "chat" | "terminal";
}): ToastPlacement {
  if (view.gjcOffline) return "column";
  if (view.centerView === "inbox") return "column";
  if (view.centerView === "parallel" && view.parallelShown) return "column";
  if (view.centerView === "projects") return "column";
  if (view.centerView === "repository" && view.repositoryShown) return "column";
  if (view.terminalSession) return "pane";
  if (view.selectedSession) return view.surface === "terminal" ? "pane" : "composer";
  return "inline";
}
