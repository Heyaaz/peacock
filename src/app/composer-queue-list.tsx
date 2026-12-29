import { canMoveRequest } from "../composer-utils";
import type { PendingRequest } from "../composer-utils";
import { t } from "../i18n";
import { QueueChip } from "./composer-queue-chip";

interface QueueListProps {
  queue: PendingRequest[];
  readOnly: boolean;
  onMove: (id: string, offset: -1 | 1) => void;
  onPull: (id: string) => void;
  onDiscard: (id: string) => void;
  onSendNow: (id: string) => Promise<void>;
  enterHintId?: string;
  onDeliverNow?: () => void;
}

export function QueueList({ queue: pendingQueue, readOnly, onMove, onPull, onDiscard, onSendNow, enterHintId, onDeliverNow }: QueueListProps) {
  const missing = pendingQueue[0]?.missingAttachments ?? [];
  return (
        <div className={`composer-queue${pendingQueue[0]?.blocked ? " composer-queue--blocked" : ""}`}>
          <div className="composer-queue-items">
            {pendingQueue.map((entry) => (
              <QueueChip key={entry.id} entry={entry}
                reorderable={pendingQueue.length > 1}
                onMoveUp={canMoveRequest(pendingQueue, entry.id, -1)
                  ? () => onMove(entry.id, -1) : undefined}
                onMoveDown={canMoveRequest(pendingQueue, entry.id, 1)
                  ? () => onMove(entry.id, 1) : undefined}
                onPull={() => onPull(entry.id)}
                onDiscard={() => onDiscard(entry.id)}
                onSendNow={() => { void onSendNow(entry.id); }}
                disabled={readOnly || entry.sending === true}
                enterHint={entry.id === enterHintId}
                onDeliverNow={entry.delivered ? onDeliverNow : undefined} />
            ))}
          </div>
          {missing.length > 0 ? (
            <small role="status">
              {t`새로고침 후 첨부를 복원하지 못했습니다: ${missing.join(", ")}`}
            </small>
          ) : pendingQueue[0]?.blocked ? (
            <small role="status">
              {t("이미 처리됐을 수 있습니다. 대화 기록을 확인한 뒤 항목을 꺼내거나 버리세요.")}
            </small>
          ) : pendingQueue.some((entry) => entry.held) ? (
            <small role="status">
              {t("중지해서 보류했습니다. 보내거나 버릴 때까지 그대로 둡니다.")}
            </small>
          ) : null}
        </div>
  );
}
