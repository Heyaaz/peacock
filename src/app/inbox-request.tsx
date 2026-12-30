import { useRef, useState, type ReactNode } from "react";
import { capabilitiesOf } from "../../shared/agent-contract";
import { MAX_TOOL_TEXT } from "../../shared/omp-rpc/transcript-records";
import type { AgentSession, QuestionSubmission, TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { pendingQuestions, pendingToolApprovals } from "../transcript-utils";
import { clickMayAnswer } from "./approval-choice";
import { ApprovalDock } from "./approval-dock";
import { describeApprovalInput } from "./approval-summary";
import { QuestionBanner } from "./question-card";
import { sessionAgentName } from "./shell-model";
import { useSettledClick } from "./use-approval-choice";
import { usePendingItems } from "./use-pending-items";
import type { SendOutcome } from "./use-single-send";

type PendingTool = Extract<TranscriptItem, { kind: "tool" }>;
type PendingQuestion = Extract<TranscriptItem, { kind: "question" }>;

export interface InboxRequests {
  read: (sessionId: string) => Promise<TranscriptItem[]>;
  resolveTool: (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) => Promise<boolean>;
  answerQuestion: (
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ) => Promise<boolean>;
}

function pendingRequests(items: TranscriptItem[]): (PendingTool | PendingQuestion)[] {
  return [...pendingQuestions(items), ...pendingToolApprovals(items)];
}

const PREVIEW_NOTE = /\[Preview truncated; full content available as artifact\]\s*$/u;

function cutBeforeArrival(text: string | undefined): boolean {
  return text !== undefined && ((text.length > MAX_TOOL_TEXT && text.endsWith("…")) || PREVIEW_NOTE.test(text));
}

function approvalCut(tool: PendingTool): boolean {
  const { fields, rest } = describeApprovalInput(tool, { diffShown: Boolean(tool.diff) });
  return (
    cutBeforeArrival(tool.command) ||
    cutBeforeArrival(tool.diff) ||
    fields.some((field) => field.truncated) ||
    rest.some((entry) => entry.truncated)
  );
}

function rejectOnly(tool: PendingTool): PendingTool {
  return { ...tool, permissionOptions: tool.permissionOptions?.filter((option) => option.kind.startsWith("reject")) };
}

function SettledClicks({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const settled = useSettledClick(ref, true);
  return (
    <div
      ref={ref}
      onClickCapture={(event) => {
        if (clickMayAnswer(event.detail, settled())) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

export function InboxRequest({
  id,
  session,
  projectLabel,
  requests,
  sending,
  onSend,
  onOpenSession,
}: {
  id: string;
  session: AgentSession;
  projectLabel: string;
  requests: InboxRequests;
  sending: boolean;
  onSend: (send: () => Promise<SendOutcome>) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { state, items, reload } = usePendingItems(session.id, true, requests.read, pendingRequests);
  const [focusedId, setFocusedId] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const capabilities = capabilitiesOf(session);
  const questions = capabilities.questions
    ? items.filter((item): item is PendingQuestion => item.kind === "question")
    : [];
  const approvals = capabilities.approvals
    ? items.filter((item): item is PendingTool => item.kind === "tool" && Boolean(item.permissionOptions?.length))
    : [];
  const question = questions[0];
  const focused = approvals.find((tool) => tool.id === focusedId) ?? approvals[0];
  const answerable = question !== undefined || focused !== undefined;

  function resolve(toolId: string, optionId: string, comment?: string, rule?: { prefix: string }): void {
    onSend(async () => {
      if (await requests.resolveTool(toolId, optionId, comment, rule)) return "done";
      reload();
      return "failed";
    });
  }

  function answer(gateId: string, submission: QuestionSubmission, idempotencyKey: string): void {
    onSend(async () => {
      if (!(await requests.answerQuestion(session.id, gateId, submission, idempotencyKey))) {
        setAttempt((current) => current + 1);
        reload();
        return "failed";
      }
      const after = await requests.read(session.id).then(pendingQuestions, () => undefined);
      if (!after?.some((item) => item.id === gateId)) return "done";
      reload();
      return "waiting";
    });
  }

  return (
    <div className="inbox-request" id={id}>
      {state === "loading" && <p className="inbox-request__note">{t("요청을 읽는 중…")}</p>}
      {state !== "loading" && !answerable && (
        <p className="inbox-request__note">{t("이 요청은 세션에서 답해야 합니다.")}</p>
      )}
      {answerable && (
        <fieldset className="inbox-request__answers" disabled={sending}>
          {question && (
            <SettledClicks key={JSON.stringify([question.id, question.cli?.requestId, question.question])}>
              <QuestionBanner pending={questions} onAnswer={answer} autoFocus={false} retryKey={attempt} />
            </SettledClicks>
          )}
          <ApprovalDock
            pending={approvals.map((tool) => (approvalCut(tool) ? rejectOnly(tool) : tool))}
            focusedId={focused?.id}
            onFocusChange={setFocusedId}
            onResolveTool={resolve}
            agentName={sessionAgentName(session)}
            projectLabel={projectLabel}
            sessionTitle={session.title}
            pageKeys={false}
          />
        </fieldset>
      )}
      {focused && approvalCut(focused) && (
        <p className="inbox-request__note" role="status">
          {t("내용이 길어 세션에서 확인해야 합니다.")}
        </p>
      )}
      <button type="button" className="button-secondary" onClick={() => onOpenSession(session.id)}>
        {t("세션 열기")}
      </button>
    </div>
  );
}
