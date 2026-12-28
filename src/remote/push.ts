import { REMOTE_PUSH_API } from "../../shared/remote-push";
import { t } from "../i18n";


export interface PushEnvironment {
  userAgent: string;
  maxTouchPoints: number;
  standalone: boolean;
  pushCapable: boolean;
}

export function browserPushEnvironment(): PushEnvironment {
  if (typeof window === "undefined" || typeof navigator === "undefined")
    return { userAgent: "", maxTouchPoints: 0, standalone: false, pushCapable: false };
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone,
    pushCapable:
      window.isSecureContext !== false &&
      "serviceWorker" in navigator &&
      "PushManager" in window &&
      "Notification" in window,
  };
}

export function isAppleMobile(environment: PushEnvironment): boolean {
  return (
    /iPhone|iPad|iPod/u.test(environment.userAgent) ||
    (/Macintosh/u.test(environment.userAgent) && environment.maxTouchPoints > 1)
  );
}

export type PushAvailability = "available" | "needs-home-screen" | "unsupported";

export function pushAvailability(environment: PushEnvironment): PushAvailability {
  if (isAppleMobile(environment) && !environment.standalone) return "needs-home-screen";
  return environment.pushCapable ? "available" : "unsupported";
}

export interface PushSubscriptionHandle {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey?: ArrayBuffer | null };
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
}

export interface PushRegistrationHandle {
  readonly pushManager: {
    getSubscription(): Promise<PushSubscriptionHandle | null>;
    subscribe(options: { userVisibleOnly: boolean; applicationServerKey: BufferSource }): Promise<PushSubscriptionHandle>;
  };
  readonly active?: { postMessage(message: unknown): void } | null;
}

export interface PushBrowser {
  permission(): NotificationPermission | "unsupported";
  requestPermission(): Promise<NotificationPermission>;
  existingRegistration(): Promise<PushRegistrationHandle | undefined>;
  registration(): Promise<PushRegistrationHandle>;
}

export interface PushHostClient {
  request<T>(path: string, init?: RequestInit): Promise<T>;
}

const WORKER_READY_TIMEOUT_MS = 10_000;

export function browserPush(): PushBrowser {
  return {
    permission: () => (typeof Notification === "undefined" ? "unsupported" : Notification.permission),
    requestPermission: () => Notification.requestPermission(),
    existingRegistration: async () =>
      ("serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined) ?? undefined,
    registration: async () => {
      await navigator.serviceWorker.register("/sw.js");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(t("알림을 받을 서비스 워커를 준비하지 못했습니다."))),
              WORKER_READY_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export const PUSH_TEXT_MESSAGE = "themis:push-text";
const OLD_PUSH_TEXT_MESSAGE = "peacock:push-text";

export function pushNotificationText() {
  const open = t("눌러서 세션을 엽니다.");
  return {
    permission: { title: t("승인이 필요합니다"), body: open },
    completed: { title: t("응답이 끝났습니다"), body: open },
    failed: { title: t("오류로 멈췄습니다"), body: open },
    activity: { title: t("새 활동이 있습니다"), body: t("눌러서 Themis를 엽니다.") },
  };
}

export function sharePushText(registration: PushRegistrationHandle): void {
  const text = pushNotificationText();
  for (const type of [PUSH_TEXT_MESSAGE, OLD_PUSH_TEXT_MESSAGE]) registration.active?.postMessage({ type, text });
}

export class PushPermissionError extends Error {
  readonly permission: NotificationPermission;

  constructor(permission: NotificationPermission) {
    super(permission === "denied" ? "Notifications are blocked" : "Notifications were not allowed");
    this.name = "PushPermissionError";
    this.permission = permission;
  }
}

export async function fetchPushKey(client: PushHostClient): Promise<string> {
  const body = await client.request<{ publicKey?: unknown }>(REMOTE_PUSH_API.publicKey);
  if (typeof body?.publicKey !== "string" || !body.publicKey)
    throw new Error(t("호스트가 알림 키를 보내지 않았습니다."));
  return body.publicKey;
}

export function decodeServerKey(key: string): Uint8Array<ArrayBuffer> {
  const base64 = key.replace(/-/gu, "+").replace(/_/gu, "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function subscribedWith(subscription: PushSubscriptionHandle, key: Uint8Array): boolean {
  const current = subscription.options?.applicationServerKey;
  if (!current) return true;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((value, index) => value === key[index]);
}

export function registerWithHost(client: PushHostClient, subscription: PushSubscriptionHandle): Promise<void> {
  return client.request<void>(REMOTE_PUSH_API.subscribe, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(subscription.toJSON()),
  });
}

export async function enablePush(client: PushHostClient, browser: PushBrowser, knownKey?: string): Promise<void> {
  const permission = await browser.requestPermission();
  if (permission !== "granted") throw new PushPermissionError(permission);
  const registration = await browser.registration();
  const key = decodeServerKey(knownKey ?? (await fetchPushKey(client)));
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !subscribedWith(subscription, key)) {
    await subscription.unsubscribe().catch(() => false);
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  sharePushText(registration);
  await registerWithHost(client, subscription);
}

export async function disablePush(client: PushHostClient, browser: PushBrowser): Promise<void> {
  const registration = await browser.existingRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await client
    .request<void>(REMOTE_PUSH_API.subscribe, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    })
    .catch(() => undefined);
  await subscription.unsubscribe().catch(() => false);
}

export async function currentPushSubscription(browser: PushBrowser): Promise<PushSubscriptionHandle | undefined> {
  if (browser.permission() !== "granted") return undefined;
  const registration = await browser.existingRegistration();
  return (await registration?.pushManager.getSubscription()) ?? undefined;
}
