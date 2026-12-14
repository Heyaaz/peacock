import { type HoldableNotification, NotificationHolder } from "./notification-holder.js";

export interface ClickableNotification extends HoldableNotification {
  on(event: "click", listener: () => void): unknown;
}

export function openSessionOnClick<T extends ClickableNotification>(
  notification: T,
  sessionId: string,
  { holder, open }: { holder: NotificationHolder<T>; open: (sessionId: string) => void },
): void {
  notification.on("click", () => open(sessionId));
  holder.hold(notification);
}
