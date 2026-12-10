/**
 * Keeps a notification that is on screen reachable until it has been answered.
 *
 * macOS reports a click to the object that showed the notification. One that nothing refers to
 * any more (a local that went out of scope when the handler returned) can be collected before
 * then, and its click is lost: the banner is pressed and nothing opens. So whoever shows a
 * notification whose click matters hands it here; it is let go when it is clicked, closed or
 * fails to show. The count is capped, because a notification that is swiped away from the
 * Notification Center may never report that it closed.
 */

/** The part of Electron's `Notification` this needs. */
export interface HoldableNotification {
  once(event: "click" | "close" | "failed", listener: () => void): unknown;
}

/** How many unanswered notifications are kept; the oldest is let go first. */
export const HELD_NOTIFICATION_LIMIT = 50;

export class NotificationHolder<T extends HoldableNotification> {
  private readonly held = new Set<T>();

  constructor(private readonly limit = HELD_NOTIFICATION_LIMIT) {}

  hold(notification: T): void {
    this.held.add(notification);
    const release = (): void => {
      this.held.delete(notification);
    };
    notification.once("click", release);
    notification.once("close", release);
    notification.once("failed", release);
    while (this.held.size > this.limit) {
      const oldest = this.held.values().next();
      if (oldest.done) break;
      this.held.delete(oldest.value);
    }
  }

  get size(): number {
    return this.held.size;
  }

  has(notification: T): boolean {
    return this.held.has(notification);
  }
}
