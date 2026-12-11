/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_PUSH_API } from "../../shared/remote-push";
import { setLanguageMode } from "../i18n";
import { RemoteRequestError } from "../remote/client";
import {
  PUSH_TEXT_MESSAGE,
  type PushBrowser,
  type PushEnvironment,
  type PushHostClient,
  type PushRegistrationHandle,
  type PushSubscriptionHandle,
} from "../remote/push";
import { PhonePushToggle } from "./phone-push-toggle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  setLanguageMode("ko");
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const HOME_SCREEN: PushEnvironment = { userAgent: IPHONE, maxTouchPoints: 5, standalone: true, pushCapable: true };
const SAFARI_TAB: PushEnvironment = { userAgent: IPHONE, maxTouchPoints: 5, standalone: false, pushCapable: false };
const HOST_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");

function subscription(endpoint = "https://web.push.apple.com/abc"): PushSubscriptionHandle & { unsubscribe: ReturnType<typeof vi.fn> } {
  return {
    endpoint,
    options: { applicationServerKey: new Uint8Array(Buffer.from(HOST_KEY, "base64url")).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
  };
}

function fakeBrowser(options: { permission?: NotificationPermission; answer?: NotificationPermission; existing?: PushSubscriptionHandle } = {}) {
  let permission = options.permission ?? "default";
  let current: PushSubscriptionHandle | null = options.existing ?? null;
  const posted: Array<{ type: string; text: { completed: { title: string } } }> = [];
  const registration: PushRegistrationHandle = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => {
        current = subscription("https://web.push.apple.com/new");
        return current;
      },
    },
    active: { postMessage: (message: unknown) => posted.push(message as (typeof posted)[number]) },
  };
  const browser: PushBrowser = {
    permission: () => permission,
    requestPermission: vi.fn(async () => {
      permission = options.answer ?? "granted";
      return permission;
    }),
    existingRegistration: async () => registration,
    registration: async () => registration,
  };
  return { browser, posted };
}

function fakeClient(options: { identity?: boolean } = {}) {
  let identity = options.identity === true;
  const calls: string[] = [];
  return {
    calls,
    becomeDevice: () => {
      identity = false;
    },
    request: (async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (identity) throw new RemoteRequestError("Pair this device with a code to receive notifications", { status: 403, code: "forbidden" });
      if (path === REMOTE_PUSH_API.publicKey) return { publicKey: HOST_KEY };
      return undefined;
    }) as PushHostClient["request"],
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(props: Parameters<typeof PhonePushToggle>[0]): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(PhonePushToggle, props)));
  await settle();
}

const toggleButton = () => host!.querySelector<HTMLButtonElement>('[role="switch"]')!;

describe("PhonePushToggle", () => {
  it("sends an iPhone browser tab to the home screen and asks the host nothing", async () => {
    const client = fakeClient();
    const { browser } = fakeBrowser();
    await mount({ client, browser: browser, environment: SAFARI_TAB });
    expect(host!.textContent).toContain("Safari나 Chrome의 공유 메뉴에서 홈 화면에 추가한 뒤 그 아이콘으로 열면 알림을 받을 수 있습니다");
    expect(toggleButton().disabled).toBe(true);
    expect(client.calls).toEqual([]);
  });

  it("asks for permission inside the tap and turns notices on", async () => {
    const client = fakeClient();
    const { browser } = fakeBrowser();
    await mount({ client, browser, environment: HOME_SCREEN });
    expect(toggleButton().getAttribute("aria-checked")).toBe("false");
    expect(toggleButton().disabled).toBe(false);
    act(() => toggleButton().click());
    // Synchronously, inside the click: iOS shows the prompt only from the gesture itself.
    expect(browser.requestPermission).toHaveBeenCalledTimes(1);
    await settle();
    expect(client.calls).toContain(`POST ${REMOTE_PUSH_API.subscribe}`);
    expect(toggleButton().getAttribute("aria-checked")).toBe("true");
  });

  it("explains a refused permission and stays off", async () => {
    const client = fakeClient();
    const { browser } = fakeBrowser({ answer: "denied" });
    await mount({ client, browser, environment: HOME_SCREEN });
    act(() => toggleButton().click());
    await settle();
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain("알림이 차단되어 있습니다");
    expect(toggleButton().getAttribute("aria-checked")).toBe("false");
    expect(client.calls).not.toContain(`POST ${REMOTE_PUSH_API.subscribe}`);
  });

  it("turns notices off, telling the host and the browser", async () => {
    const existing = subscription();
    const client = fakeClient();
    const { browser } = fakeBrowser({ permission: "granted", existing });
    await mount({ client, browser, environment: HOME_SCREEN });
    expect(toggleButton().getAttribute("aria-checked")).toBe("true");
    // The open sheet re-registers the phone, in case the host lost track of it.
    expect(client.calls.filter((call) => call === `POST ${REMOTE_PUSH_API.subscribe}`)).toHaveLength(1);
    act(() => toggleButton().click());
    await settle();
    expect(client.calls).toContain(`DELETE ${REMOTE_PUSH_API.subscribe}`);
    expect(existing.unsubscribe).toHaveBeenCalled();
    expect(toggleButton().getAttribute("aria-checked")).toBe("false");
  });

  it("hands the worker new sentences when the language changes", async () => {
    const { browser, posted } = fakeBrowser({ permission: "granted", existing: subscription() });
    await mount({ client: fakeClient(), browser, environment: HOME_SCREEN });
    act(() => {
      setLanguageMode("en");
    });
    await settle();
    expect(posted.at(-1)?.type).toBe(PUSH_TEXT_MESSAGE);
    expect(posted.at(-1)?.text.completed.title).toBe("Response finished");
  });

  it("offers a pairing code to a phone the host let in by its Tailscale login", async () => {
    const client = fakeClient({ identity: true });
    const { browser } = fakeBrowser();
    const bridge = {
      pair: vi.fn(async () => {
        client.becomeDevice();
      }),
    };
    await mount({ client, bridge, browser, environment: HOME_SCREEN });
    expect(host!.textContent).toContain("Tailscale 로그인만으로 들어온 기기는 알림을 받을 수 없습니다");
    expect(toggleButton().disabled).toBe(true);
    const input = host!.querySelector<HTMLInputElement>(".phone-push__pairing input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "ABCD2345");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      host!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(bridge.pair).toHaveBeenCalledWith("ABCD2345");
    expect(host!.querySelector(".phone-push__pairing")).toBeNull();
    expect(toggleButton().disabled).toBe(false);
    expect(client.calls.filter((call) => call === `GET ${REMOTE_PUSH_API.publicKey}`)).toHaveLength(2);
  });
});
