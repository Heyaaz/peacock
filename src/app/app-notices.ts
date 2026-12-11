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
