
export interface HoldableNotification {
  once(event: "click" | "close" | "failed", listener: () => void): unknown;
}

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
