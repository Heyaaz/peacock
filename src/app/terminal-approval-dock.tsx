import { useState } from "react";
import type { TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { pendingToolApprovals } from "../transcript-utils";
import { ApprovalDock, type ApprovalDockResolve } from "./approval-dock";
import { usePendingItems } from "./use-pending-items";

export function TerminalApprovalDock({
  sessionId,
  waiting,
  read,
  onResolveTool,
  agentName,
  projectLabel,
  sessionTitle,
}: {
  sessionId: string;
  waiting: boolean;
  read: (sessionId: string) => Promise<TranscriptItem[]>;
  onResolveTool: ApprovalDockResolve;
  agentName?: string;
  projectLabel?: string;
  sessionTitle?: string;
}) {
  const [focusedId, setFocusedId] = useState<string>();
  const { items: pending } = usePendingItems(sessionId, waiting, read, pendingToolApprovals);

  const focused = pending.find((tool) => tool.id === focusedId) ?? pending[0];
  if (!focused) return null;
  return (
    <div className="terminal-approval-dock">
      <ApprovalDock
        pending={pending}
        focusedId={focused.id}
        onFocusChange={setFocusedId}
        onResolveTool={onResolveTool}
        agentName={agentName}
        projectLabel={projectLabel}
        sessionTitle={sessionTitle}
      />
      <button type="button" className="button-secondary" onClick={() => onResolveTool(focused.id, "defer")}>
        {t("터미널에서 답하기")}
      </button>
    </div>
  );
}
