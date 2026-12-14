import { t } from "../i18n";

export interface NotificationApi {
  readonly permission: NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  new (title: string, options?: NotificationOptions): unknown;
}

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
