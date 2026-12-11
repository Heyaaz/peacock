import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { NotificationHolder } from "./notification-holder.js";
import { openSessionOnClick } from "./session-notice.js";

/** The slice of Electron's Notification this listens to. */
class FakeNotification extends EventEmitter {}

describe("openSessionOnClick", () => {
  it("opens the session the notice was raised for when it is pressed", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const open = vi.fn();
    const notification = new FakeNotification();
    openSessionOnClick(notification, "session-7", { holder, open });
    expect(open).not.toHaveBeenCalled();
    notification.emit("click");
    expect(open).toHaveBeenCalledExactlyOnceWith("session-7");
  });

  it("keeps each notice to its own session when several are on screen", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const open = vi.fn();
    const first = new FakeNotification();
    const second = new FakeNotification();
    openSessionOnClick(first, "a", { holder, open });
    openSessionOnClick(second, "b", { holder, open });
    second.emit("click");
    first.emit("click");
    expect(open.mock.calls).toEqual([["b"], ["a"]]);
  });

  it("keeps the notification reachable until it is answered, so macOS can still report the press", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const notification = new FakeNotification();
    openSessionOnClick(notification, "a", { holder, open: vi.fn() });
    expect(holder.has(notification)).toBe(true);
    notification.emit("click");
    expect(holder.has(notification)).toBe(false);
  });

  it("opens nothing for a notice that was closed without being pressed", () => {
    const holder = new NotificationHolder<FakeNotification>();
    const open = vi.fn();
    const notification = new FakeNotification();
    openSessionOnClick(notification, "a", { holder, open });
    notification.emit("close");
    expect(open).not.toHaveBeenCalled();
    expect(holder.size).toBe(0);
  });
});
