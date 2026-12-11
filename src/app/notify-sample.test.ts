// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { notificationPermission, showSampleNotification, type NotificationApi } from "./notify-sample";

function fakeApi(permission: NotificationPermission, requested: NotificationPermission = permission) {
  const shown: { title: string; options?: NotificationOptions }[] = [];
  const requestPermission = vi.fn().mockResolvedValue(requested);
  class FakeNotification {
    static permission = permission;
    static requestPermission = requestPermission;
    constructor(title: string, options?: NotificationOptions) {
      shown.push({ title, options });
    }
  }
  return { api: FakeNotification as unknown as NotificationApi, shown, requestPermission };
}

describe("showSampleNotification", () => {
  it("asks for permission when it has not been asked, then shows one", async () => {
    const { api, shown, requestPermission } = fakeApi("default", "granted");
    await expect(showSampleNotification(api)).resolves.toBe(true);
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Peacock");
    expect(shown[0]!.options?.body).toContain("알림이 켜졌습니다");
  });

  it("shows one without asking when permission is already granted", async () => {
    const { api, shown, requestPermission } = fakeApi("granted");
    await expect(showSampleNotification(api)).resolves.toBe(true);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(shown).toHaveLength(1);
  });

  it("shows nothing when permission is refused", async () => {
    const denied = fakeApi("denied");
    await expect(showSampleNotification(denied.api)).resolves.toBe(false);
    expect(denied.shown).toHaveLength(0);
    const refusedNow = fakeApi("default", "denied");
    await expect(showSampleNotification(refusedNow.api)).resolves.toBe(false);
    expect(refusedNow.shown).toHaveLength(0);
  });

  it("says no instead of throwing when the API is missing or breaks", async () => {
    await expect(showSampleNotification(undefined)).resolves.toBe(false);
    class Broken {
      static permission = "granted";
      static requestPermission = vi.fn();
      constructor() {
        throw new Error("no notification center");
      }
    }
    await expect(showSampleNotification(Broken as unknown as NotificationApi)).resolves.toBe(false);
  });
});

describe("notificationPermission", () => {
  it("reads the window's permission, and says nothing where there is no API", () => {
    expect(notificationPermission({ permission: "default" })).toBe("default");
    expect(notificationPermission({ permission: "granted" })).toBe("granted");
    expect(notificationPermission(undefined)).toBeUndefined();
    const hostile = {
      get permission(): NotificationPermission {
        throw new Error("no");
      },
    };
    expect(notificationPermission(hostile)).toBeUndefined();
  });
});
