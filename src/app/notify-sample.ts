import { t } from "../i18n";

/** The part of the Notification API the sample uses, so a test can stand in for it. */
export interface NotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): unknown;
}

/**
 * Shows one notification now, so macOS asks for permission while the person is looking at the card
 * rather than whenever the first real one arrives. Nothing here is the card's business when it
 * fails: a window that cannot show one is where the first real notification will say so.
 *
 * Resolves whether one was shown.
 */
export async function showSampleNotification(
  api: NotificationApi | undefined = typeof Notification === "undefined" ? undefined : Notification,
): Promise<boolean> {
  if (!api) return false;
  try {
    const permission = api.permission === "default" ? await api.requestPermission() : api.permission;
    if (permission !== "granted") return false;
    new api("Peacock", { body: t("알림이 켜졌습니다. 작업이 끝나면 이렇게 알려 드립니다.") });
    return true;
  } catch {
    return false;
  }
}
