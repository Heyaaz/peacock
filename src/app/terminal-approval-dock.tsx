import { useEffect, useState } from "react";
import { transcriptItemsEqual } from "../../shared/transcript-item-equal";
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
    setFound((current) => (current.length === 0 ? current : []));
  }, [waiting, sessionId]);

  useEffect(() => {
    if (!waiting) return;
    let active = true;
    let loading = false;
    let again = false;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      window.clearTimeout(timer);
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      const pending = await read(sessionId).then(pendingToolApprovals, () => undefined);
      loading = false;
      if (!active) return;
      if (pending) setFound((current) => (transcriptItemsEqual(current, pending) ? current : pending));
      if (again) {
        again = false;
        void load();
      } else if (!document.hidden) {
        timer = window.setTimeout(() => void load(), APPROVAL_POLL_MS);
      }
    };
    const refresh = (): void => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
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
