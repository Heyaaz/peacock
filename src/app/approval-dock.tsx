import type { PermissionOption } from "../../shared/agent-contract";
import { defaultRulePrefix, normalizeRulePrefix } from "../../shared/command-rules";
import type { TranscriptItem } from "../backend/types";
import { compactToolCommand } from "../composer-utils";
import { t } from "../i18n";
import { ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { clickMayAnswer, pickedChoice } from "./approval-choice";
import { toolDisplayName } from "./format";
import { ApprovalBanner } from "./transcript-overlays";
import { ApprovalOptionButtons, ToolApprovalPreview } from "./transcript-tool-card";
import { useApprovalKeys, useSettledClick } from "./use-approval-choice";
import "./approval-dock.css";

type PendingTool = Extract<TranscriptItem, { kind: "tool" }>;

export interface ApprovalDockResolve {
  (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }): void;
}

export interface ApprovalDockProps {
  pending: PendingTool[];
  /** Which pending approval the dock shows and ⌘↵/⌘⌫ answer. */
  focusedId?: string;
  /** Brings the focused call's own card on screen, and its inspector when it has one. */
  onReveal: (toolId: string) => void;
  onFocusChange: (toolId: string) => void;
  /**
   * Makes the dock actionable. Without it the location-only banner is drawn instead, which is
   * what a terminal agent's chat, with no approval channel of its own, keeps using.
   */
  onResolveTool?: ApprovalDockResolve;
  /** Shown in place of the choices when the runtime supplied none, so the reason is not a bare #. */
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
  /** Who and where is waiting, so a dock over a long conversation still says whose call it is. */
  agentName?: string;
  projectLabel?: string;
  sessionTitle?: string;
}

/**
 * The actionable approval strip above the composer: the focused waiting call's command or diff and
 * the choices the runtime supplied, where the reply is typed. It repeats the focused card rather
 * than replacing it -- the card keeps its own controls and the banner behaviour -- and it never
 * opens a second approval of its own: `onResolveTool` is the same backend answer the card sends.
 */
export function ApprovalDock({
  pending,
  focusedId,
  onReveal,
  onFocusChange,
  onResolveTool,
  autoDenyHint,
  agentName,
  projectLabel,
  sessionTitle,
}: ApprovalDockProps) {
  const dockRef = useRef<HTMLElement | null>(null);
  if (pending.length === 0) return null;
  if (!onResolveTool) {
    return (
      <ApprovalBanner
        pending={pending}
        focusedId={focusedId}
        onReveal={onReveal}
        onFocusChange={onFocusChange}
      />
    );
  }
  const focused = pending.find((tool) => tool.id === focusedId) ?? pending[0]!;
  const context = [agentName, projectLabel, sessionTitle].filter(Boolean).join(" · ");
  return (
    <section className="approval-dock" aria-label={t("승인 대기")} ref={dockRef}>
      <header className="approval-dock-head">
        <ShieldCheck size={14} aria-hidden="true" />
        <div className="approval-dock-heading">
          <strong role="status">{t("승인 대기 {0}개", { 0: pending.length })}</strong>
          {context && (
            <small className="approval-dock-context" title={context}>
              {context}
            </small>
          )}
        </div>
        <div className="approval-dock-nav">
          {pending.length > 1 && (
            <button
              type="button"
              className="approval-dock-next"
              onClick={() => {
                const index = pending.findIndex((tool) => tool.id === focused.id);
                const next = pending[(index + 1) % pending.length]!;
                onFocusChange(next.id);
                onReveal(next.id);
              }}
            >
              {t("다음 대기 (")}{pending.length})
            </button>
          )}
          <button
            type="button"
            className="approval-dock-jump"
            onClick={() => {
              onFocusChange(focused.id);
              onReveal(focused.id);
            }}
          >
            {t("해당 위치로 이동")}
          </button>
        </div>
      </header>
      <div className="approval-dock-body">
        <p className="approval-dock-what">
          <strong>{toolDisplayName(focused.name)}</strong>
          {focused.description && <span>{focused.description}</span>}
        </p>
        <ToolApprovalPreview tool={focused} />
      </div>
      {/* Keyed by the call, so a comment, a rule prefix and a picked choice never follow the
          person to the next approval that becomes focused. */}
      <ApprovalDockDecision
        key={`${focused.sessionId}:${focused.id}`}
        tool={focused}
        dockRef={dockRef}
        onResolveTool={onResolveTool}
        autoDenyHint={autoDenyHint}
      />
    </section>
  );
}

function ApprovalDockDecision({
  tool,
  dockRef,
  onResolveTool,
  autoDenyHint,
}: {
  tool: PendingTool;
  dockRef: RefObject<HTMLElement | null>;
  onResolveTool: ApprovalDockResolve;
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
}) {
  const options = tool.permissionOptions ?? [];
  const [pickedOption, setPickedOption] = useState<string>();
  const [rejectComment, setRejectComment] = useState("");
  const [editedRulePrefix, setEditedRulePrefix] = useState<string>();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pickedIndex = pickedChoice(options, pickedOption);
  const settledClick = useSettledClick(dockRef, true);
  const command = tool.command ? compactToolCommand(tool.command) : undefined;
  const rulableCommand = tool.name === "bash" ? command?.fullText : undefined;
  const rulePrefix = editedRulePrefix ?? (rulableCommand ? defaultRulePrefix(rulableCommand) : "");
  const validRulePrefix = normalizeRulePrefix(rulePrefix);
  const allowOnce = options.find((option) => option.kind === "allow_once");
  const rejectOnce = options.find((option) => option.kind === "reject_once");
  const rejectOffered = options.some((option) => option.kind.startsWith("reject"));

  function pick(index: number): void {
    const option = options[index];
    if (!option) return;
    setPickedOption(option.optionId);
    optionRefs.current[index]?.focus();
  }

  function answer(option: PermissionOption, event: ReactMouseEvent<HTMLButtonElement>): void {
    if (!clickMayAnswer(event.detail, settledClick())) return;
    const reject = option.kind.startsWith("reject");
    onResolveTool(tool.id, option.optionId, reject ? rejectComment.trim() || undefined : undefined);
  }

  /** The dock owns the choices while it is up, so its arrows and number keys work like the card's did. */
  useApprovalKeys({
    card: dockRef,
    waiting: options.length > 0,
    active: true,
    count: options.length,
    current: () => pickedIndex,
    pick,
  });

  if (options.length === 0) {
    return autoDenyHint ? (
      <footer className="approval-dock-actions approval-dock-actions--notice">
        <span className="approval-dock-auto-deny">
          <ShieldCheck size={14} aria-hidden="true" /> {autoDenyHint.message}
        </span>
        {autoDenyHint.onOpenSettings && (
          <button type="button" className="button-secondary" onClick={autoDenyHint.onOpenSettings}>
            {t("설정 열기")}
          </button>
        )}
      </footer>
    ) : null;
  }

  return (
    <footer className="approval-dock-actions">
      <div className="approval-dock-choice-line">
        <span className="approval-dock-hint">
          <ShieldCheck size={14} aria-hidden="true" /> {t("승인이 필요합니다")}
          {options.length > 1 && (
            <small className="permission-keys" aria-hidden="true">
              {t`1–${String(Math.min(options.length, 9))} 선택 · ↑↓ 이동 · Enter 확인`}
            </small>
          )}
        </span>
        <div className="approval-dock-options">
          <ApprovalOptionButtons
            options={options}
            pickedIndex={pickedIndex}
            optionRefs={optionRefs}
            allowOnce={allowOnce}
            advertiseShortcuts
            onFocusOption={(option) => setPickedOption(option.optionId)}
            onAnswer={answer}
          />
        </div>
      </div>
      {rejectOffered && (
        <input
          className="approval-dock-comment"
          value={rejectComment}
          maxLength={4096}
          aria-label={t("거절할 때 에이전트에게 남길 말")}
          placeholder={t("거절할 때 에이전트에게 남길 말 (선택)")}
          onChange={(event) => setRejectComment(event.target.value)}
        />
      )}
      {rulableCommand && (allowOnce || rejectOnce) && (
        <div className="approval-dock-rule">
          <input
            value={rulePrefix}
            maxLength={200}
            aria-label={t("규칙으로 저장할 명령 앞부분")}
            aria-invalid={!validRulePrefix}
            onChange={(event) => setEditedRulePrefix(event.target.value)}
          />
          {allowOnce && (
            <button
              type="button"
              className="button-primary"
              disabled={!validRulePrefix}
              onClick={(event) =>
                validRulePrefix &&
                clickMayAnswer(event.detail, settledClick()) &&
                onResolveTool(tool.id, allowOnce.optionId, undefined, { prefix: validRulePrefix })
              }
            >
              {t("앞부분 항상 허용")}
            </button>
          )}
          {rejectOnce && (
            <button
              type="button"
              className="button-secondary"
              disabled={!validRulePrefix}
              onClick={(event) =>
                validRulePrefix &&
                clickMayAnswer(event.detail, settledClick()) &&
                onResolveTool(tool.id, rejectOnce.optionId, rejectComment.trim() || undefined, {
                  prefix: validRulePrefix,
                })
              }
            >
              {t("앞부분 항상 거부")}
            </button>
          )}
        </div>
      )}
    </footer>
  );
}
