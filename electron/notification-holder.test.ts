import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { HELD_NOTIFICATION_LIMIT, NotificationHolder } from "./notification-holder.js";

/** The slice of Electron's Notification the holder listens to. */
class FakeNotification extends EventEmitter {}

describe("NotificationHolder", () => {
  it("keeps a notification reachable until it is clicked", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const notification = new FakeNotification();
    holder.hold(notification);
    expect(holder.has(notification)).toBe(true);
    expect(holder.size).toBe(1);
    notification.emit("click");
    expect(holder.has(notification)).toBe(false);
    expect(holder.size).toBe(0);
  });

  it("lets go when the notification closes or fails to show", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const closed = new FakeNotification();
    const failed = new FakeNotification();
    holder.hold(closed);
    holder.hold(failed);
    closed.emit("close");
    expect(holder.size).toBe(1);
    failed.emit("failed");
    expect(holder.size).toBe(0);
  });

  it("holds several at once, and one answered does not release the others", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const first = new FakeNotification();
    const second = new FakeNotification();
    holder.hold(first);
    holder.hold(second);
    first.emit("click");
    expect(holder.has(first)).toBe(false);
    expect(holder.has(second)).toBe(true);
  });

  it("drops the oldest once more are held than the limit, since a swiped notification may never say it closed", () => {
    const holder = new NotificationHolder<FakeNotification>(3);
    const all = Array.from({ length: 5 }, () => new FakeNotification());
    for (const notification of all) holder.hold(notification);
    expect(holder.size).toBe(3);
    expect(all.map((notification) => holder.has(notification))).toEqual([false, false, true, true, true]);
    expect(HELD_NOTIFICATION_LIMIT).toBeGreaterThan(3);
  });

  it("does not leak a listener's release into a notification that is held again later", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const notification = new FakeNotification();
    holder.hold(notification);
    notification.emit("close");
    holder.hold(notification);
    expect(holder.has(notification)).toBe(true);
    notification.emit("click");
    expect(holder.has(notification)).toBe(false);
  });
});
