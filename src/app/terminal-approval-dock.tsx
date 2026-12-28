import { useEffect, useState } from "react";
import type { TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { pendingToolApprovals } from "../transcript-utils";
import { ApprovalDock, type ApprovalDockResolve } from "./approval-dock";

const APPROVAL_POLL_MS = 1000;

type PendingTool = Extract<TranscriptItem, { kind: "tool" }>;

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
  const [found, setFound] = useState<PendingTool[]>([]);
  const [focusedId, setFocusedId] = useState<string>();

  useEffect(() => {
    if (!waiting) {
      setFound([]);
      return;
    }
    let active = true;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      const pending = await read(sessionId).then(pendingToolApprovals, () => []);
      if (!active) return;
      setFound(pending);
      timer = window.setTimeout(() => void load(), APPROVAL_POLL_MS);
    };
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [waiting, read, sessionId]);

  const pending = waiting ? found.filter((tool) => tool.sessionId === sessionId) : [];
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
