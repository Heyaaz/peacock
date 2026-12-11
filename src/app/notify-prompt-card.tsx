import { Bell } from "lucide-react";
import { useState } from "react";
import type { NotificationPreferences, SettingsDesktopBridge } from "../../shared/agent-contract";
import { t, useLanguage } from "../i18n";
import { showSampleNotification } from "./notify-sample";
import { notifyPromptShowing, withNotificationsOn } from "./notify-prompt-rules";
import {
  answerNotifyPrompt,
  notificationBridge,
  useNotifyPromptSnapshot,
} from "./notify-prompt-store";

/**
 * The offer to turn notifications on, made once a task has started: the moment a notification is
 * plainly useful, because something is now working for the person. A card above the message box,
 * never a dialog. Adapted from OpenBot's notifications/notify-prompt.tsx (MIT).
 *
 * "알림 켜기" turns on the notifications for a finished task, a question or approval waiting, and a
 * failure, and shows one sample so macOS asks for its permission now. "나중에" only closes the card.
 * Both are answers: the card is not drawn again, and Settings still has every switch. A save that
 * fails says why and leaves the card, so the person can try again or say "나중에".
 */
export function NotifyPromptCard({
  preferences,
  onSaved,
  bridge = notificationBridge(),
  sample = showSampleNotification,
}: {
  /** The notification preferences as the window holds them now. */
  preferences: NotificationPreferences;
  /** The preferences the host saved, so the window's copy follows. */
  onSaved?: (saved: NotificationPreferences) => void;
  bridge?: SettingsDesktopBridge;
  /** Shows the sample notification; replaced in tests. */
  sample?: () => Promise<unknown>;
}) {
  useLanguage();
  const state = useNotifyPromptSnapshot();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!bridge || !notifyPromptShowing(state)) return null;

  async function turnOn(save: SettingsDesktopBridge): Promise<void> {
    setPending(true);
    setError("");
    try {
      const next = withNotificationsOn(preferences);
      // Already on is the usual case: only the permission is left to ask for.
      if (next !== preferences) {
        const saved = await save.setNotificationPreferences(next);
        onSaved?.(saved);
      }
      // The sample is the part macOS may refuse; it never keeps the card from being answered.
      void sample().catch(() => undefined);
      answerNotifyPrompt("enabled");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setPending(false);
    }
  }

  return (
    <aside className="notify-prompt" role="note" aria-busy={pending || undefined} data-notify-prompt="">
      <Bell size={14} aria-hidden="true" />
      <span className="notify-prompt__text">
        <span>{t("작업이 끝나거나 승인이 필요할 때 알림으로 알려 드릴까요?")}</span>
        <small>{t("macOS가 알림 허용을 물으면 허용을 눌러 주세요.")}</small>
        {error ? (
          <small className="notify-prompt__error" role="alert">
            {t("알림을 켜지 못했습니다: {0}", { 0: error })}
          </small>
        ) : null}
      </span>
      <button type="button" className="button-secondary" disabled={pending} onClick={() => answerNotifyPrompt("later")}>
        {t("나중에")}
      </button>
      <button type="button" className="button-primary" disabled={pending} onClick={() => void turnOn(bridge)}>
        {t("알림 켜기")}
      </button>
    </aside>
  );
}
