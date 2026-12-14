import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { QueuedMessage } from "../../shared/agent-contract";
import { normalizeComposerText } from "../composer-utils";
import { t } from "../i18n";
import { composerQueue, subscribeComposerQueue } from "./composer-session";

export function RuntimeQueue({
  sessionId,
  queued,
  onPromote,
  onRemove,
}: {
  sessionId: string;
  queued: readonly QueuedMessage[];
  onPromote: (message: QueuedMessage) => void;
  onRemove: (message: QueuedMessage) => void;
}) {
  const [, setRevision] = useState(0);
  useEffect(
    () => subscribeComposerQueue(sessionId, () => setRevision((revision) => revision + 1)),
    [sessionId],
  );
  const delivered = new Set(
    composerQueue(sessionId)
      .filter((entry) => entry.delivered)
      .map((entry) => normalizeComposerText(entry.text)),
  );
  const visible = queued.filter(
    (message) =>
      message.mode !== "steer" ||
      !delivered.has(normalizeComposerText(message.text)),
  );
  if (visible.length === 0) return null;
  return (
    <div className="composer-queue runtime-queue" aria-label={t("omp가 들고 있는 메시지")}>
      <div className="composer-queue-items">
        {visible.map((message) => (
          <span key={message.id} className={`composer-queue-item composer-queue-item--${message.mode === "steer" ? "steer" : "queue"}`}>
            <em className="runtime-queue-mode">{message.mode === "steer" ? t("다음 단계에 전달") : t("턴 뒤에 전달")}</em>
            <span className="composer-queue-text" title={message.text}>
              {message.label}
            </span>
            <button type="button" className="composer-queue-discard" aria-label={t("대기 항목 버리기")} onClick={() => onRemove(message)}>
              <X size={10} />
            </button>
            {message.mode === "followUp" && (
              <button type="button" className="composer-queue-send" onClick={() => onPromote(message)}>
                {t("지금 보내기")}
              </button>
            )}
          </span>
        ))}
      </div>
    </div>
  );
}
