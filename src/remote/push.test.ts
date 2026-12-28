import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_PUSH_API } from "../../shared/remote-push";
import { setLanguageMode } from "../i18n";
import {
  PUSH_TEXT_MESSAGE,
  PushPermissionError,
  decodeServerKey,
  disablePush,
  enablePush,
  pushAvailability,
  pushNotificationText,
  type PushBrowser,
  type PushEnvironment,
  type PushHostClient,
  type PushRegistrationHandle,
  type PushSubscriptionHandle,
} from "./push";

afterEach(() => setLanguageMode("ko"));

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";

function env(overrides: Partial<PushEnvironment>): PushEnvironment {
  return { userAgent: ANDROID, maxTouchPoints: 5, standalone: false, pushCapable: true, ...overrides };
}

const HOST_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
const OTHER_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]).toString("base64url");

function fakeSubscription(endpoint = "https://web.push.apple.com/abc", key = HOST_KEY): PushSubscriptionHandle & {
  unsubscribe: ReturnType<typeof vi.fn>;
} {
  return {
    endpoint,
    options: { applicationServerKey: new Uint8Array(Buffer.from(key, "base64url")).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

function fakeBrowser(options: { permission?: NotificationPermission; existing?: PushSubscriptionHandle | null } = {}) {
  const order: string[] = [];
  const created = fakeSubscription("https://web.push.apple.com/new");
  let current = options.existing ?? null;
  const posted: unknown[] = [];
  const registration: PushRegistrationHandle = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: vi.fn(async () => {
        order.push("subscribe");
        current = created;
        return created;
      }),
    },
    active: { postMessage: (message: unknown) => posted.push(message) },
  };
  const browser: PushBrowser = {
    permission: () => options.permission ?? "default",
    requestPermission: vi.fn(async () => {
      order.push("permission");
      return options.permission === "denied" ? "denied" : "granted";
    }),
    existingRegistration: async () => registration,
    registration: async () => registration,
  };
  return { browser, registration, created, order, posted };
}

function fakeClient(order: string[] = []) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  return {
    calls,
    request: (async (path: string, init?: RequestInit) => {
      order.push(`${init?.method ?? "GET"} ${path}`);
      calls.push({ path, ...(init ? { init } : {}) });
      if (path === REMOTE_PUSH_API.publicKey) return { publicKey: HOST_KEY };
      return undefined;
    }) as PushHostClient["request"],
  };
}

describe("pushAvailability", () => {
  it("sends an iPhone browser tab to the home screen", () => {
    expect(pushAvailability(env({ userAgent: IPHONE, standalone: false, pushCapable: false }))).toBe("needs-home-screen");
  });

  it("treats an iPad asking for the desktop site as iOS", () => {
    expect(pushAvailability(env({ userAgent: IPAD_DESKTOP, maxTouchPoints: 5, standalone: false }))).toBe("needs-home-screen");
    expect(pushAvailability(env({ userAgent: IPAD_DESKTOP, maxTouchPoints: 0, standalone: false }))).toBe("available");
  });

  it("offers push to a home-screen app that has the API", () => {
    expect(pushAvailability(env({ userAgent: IPHONE, standalone: true }))).toBe("available");
    expect(pushAvailability(env({ userAgent: IPHONE, standalone: true, pushCapable: false }))).toBe("unsupported");
  });

  it("offers push to an Android browser tab", () => {
    expect(pushAvailability(env({ userAgent: ANDROID }))).toBe("available");
  });
});

describe("decodeServerKey", () => {
  it("reads base64url without padding", () => {
    const bytes = decodeServerKey(HOST_KEY);
    expect(bytes).toHaveLength(65);
    expect(bytes[0]).toBe(4);
    expect(Buffer.from(bytes).toString("base64url")).toBe(HOST_KEY);
  });
});

describe("enablePush", () => {
  it("asks for permission before anything else, then subscribes and tells the host", async () => {
    const { browser, order, created, posted } = fakeBrowser();
    const client = fakeClient(order);
    await enablePush(client, browser);
    expect(order[0]).toBe("permission");
    expect(order).toEqual(["permission", `GET ${REMOTE_PUSH_API.publicKey}`, "subscribe", `POST ${REMOTE_PUSH_API.subscribe}`]);
    const sent = client.calls.at(-1)!;
    expect(JSON.parse(String(sent.init?.body))).toEqual(created.toJSON());
    expect(posted).toEqual([
      { type: PUSH_TEXT_MESSAGE, text: pushNotificationText() },
      { type: "peacock:push-text", text: pushNotificationText() },
    ]);
  });

  it("uses a key read ahead of the tap", async () => {
    const { browser, order } = fakeBrowser();
    await enablePush(fakeClient(order), browser, HOST_KEY);
    expect(order).toEqual(["permission", "subscribe", `POST ${REMOTE_PUSH_API.subscribe}`]);
  });

  it("stops at a refused permission without touching the host", async () => {
    const { browser, order } = fakeBrowser({ permission: "denied" });
    const client = fakeClient(order);
    await expect(enablePush(client, browser)).rejects.toBeInstanceOf(PushPermissionError);
    expect(client.calls).toEqual([]);
  });

  it("replaces a subscription made for another host key", async () => {
    const stale = fakeSubscription("https://web.push.apple.com/stale", OTHER_KEY);
    const { browser, order } = fakeBrowser({ existing: stale });
    await enablePush(fakeClient(order), browser, HOST_KEY);
    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(order).toContain("subscribe");
  });

  it("reuses a subscription made for this host key", async () => {
    const existing = fakeSubscription();
    const { browser, order } = fakeBrowser({ existing });
    const client = fakeClient(order);
    await enablePush(client, browser, HOST_KEY);
    expect(order).not.toContain("subscribe");
    expect(JSON.parse(String(client.calls.at(-1)?.init?.body)).endpoint).toBe(existing.endpoint);
  });
});

describe("disablePush", () => {
  it("tells the host which endpoint to forget and drops it from the browser", async () => {
    const existing = fakeSubscription();
    const { browser } = fakeBrowser({ permission: "granted", existing });
    const client = fakeClient();
    await disablePush(client, browser);
    expect(client.calls).toEqual([
      expect.objectContaining({ path: REMOTE_PUSH_API.subscribe, init: expect.objectContaining({ method: "DELETE" }) }),
    ]);
    expect(JSON.parse(String(client.calls[0]!.init?.body))).toEqual({ endpoint: existing.endpoint });
    expect(existing.unsubscribe).toHaveBeenCalled();
  });

  it("drops the browser's subscription even when the host cannot be reached", async () => {
    const existing = fakeSubscription();
    const { browser } = fakeBrowser({ permission: "granted", existing });
    const client = {
      request: (async () => {
        throw new Error("offline");
      }) as PushHostClient["request"],
    };
    await disablePush(client, browser);
    expect(existing.unsubscribe).toHaveBeenCalled();
  });
});

describe("pushNotificationText", () => {
  it("names no session and follows the app's language", () => {
    const korean = pushNotificationText();
    expect(korean.permission.title).toBe("승인이 필요합니다");
    expect(korean.completed.title).toBe("응답이 끝났습니다");
    setLanguageMode("en");
    const english = pushNotificationText();
    expect(english.permission.title).toBe("Approval required");
    expect(english.completed.body).toBe("Tap to open the session.");
  });
});
