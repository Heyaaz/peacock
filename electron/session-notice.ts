import { type HoldableNotification, NotificationHolder } from "./notification-holder.js";

/** The slice of Electron's `Notification` the click is wired to. */
export interface ClickableNotification extends HoldableNotification {
  on(event: "click", listener: () => void): unknown;
}

/**
 * Makes pressing the notice about session `sessionId` open that session (#275). A press used to
 * only bring a window forward, leaving the person to find which session had finished or asked
 * for something; `open` is the same path a menu bar row takes (the deep-link queue, which also
 * creates and reveals the window).
 *
 * The session is the one the notice was raised for, fixed when it is raised: the window may be
 * showing another session by the time it is pressed.
 *
 * The notification is also kept in `holder` until it is answered. macOS reports a press to the
 * object that showed the notification, and one that nothing refers to any more can be collected
 * first, so that its press opens nothing (notification-holder.ts).
 */
export function openSessionOnClick<T extends ClickableNotification>(
  notification: T,
  sessionId: string,
  { holder, open }: { holder: NotificationHolder<T>; open: (sessionId: string) => void },
): void {
  notification.on("click", () => open(sessionId));
  holder.hold(notification);
}
