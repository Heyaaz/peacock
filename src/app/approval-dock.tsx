import type { PermissionOption } from "../../shared/agent-contract";
import { defaultRulePrefix, normalizeRulePrefix } from "../../shared/command-rules";
import type { TranscriptItem } from "../backend/types";
import { compactToolCommand } from "../composer-utils";
import { t } from "../i18n";
import { ShieldCheck } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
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
  focusedId?: string;
  onReveal?: (toolId: string) => void;
  onFocusChange: (toolId: string) => void;
  onResolveTool?: ApprovalDockResolve;
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
  agentName?: string;
  projectLabel?: string;
  sessionTitle?: string;
  pageKeys?: boolean;
}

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
  pageKeys = true,
}: ApprovalDockProps) {
  const dockRef = useRef<HTMLElement | null>(null);
  if (pending.length === 0) return null;
  if (!onResolveTool) {
    return (
      <ApprovalBanner
        pending={pending}
        focusedId={focusedId}
        onReveal={onReveal ?? onFocusChange}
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
                onReveal?.(next.id);
              }}
            >
              {t("다음 대기 (")}{pending.length})
            </button>
          )}
          {onReveal && (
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
          )}
        </div>
      </header>
      <ApprovalDockBody key={`body:${focused.sessionId}:${focused.id}`} tool={focused} />
      <ApprovalDockDecision
        key={`${focused.sessionId}:${focused.id}`}
        tool={focused}
        dockRef={dockRef}
        onResolveTool={onResolveTool}
        autoDenyHint={autoDenyHint}
        pageKeys={pageKeys}
      />
    </section>
  );
}

function ApprovalDockBody({ tool }: { tool: PendingTool }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const measure = (): void => setMore(body.scrollHeight - body.clientHeight - body.scrollTop > 1);
    measure();
    body.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    for (const element of [body, ...body.children]) observer?.observe(element);
    return () => {
      body.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  });
  return (
    <div className="approval-dock-body" ref={bodyRef} data-more={more || undefined}>
      <p className="approval-dock-what">
        <strong>{toolDisplayName(tool.name)}</strong>
        {tool.description && <span>{tool.description}</span>}
      </p>
      <ToolApprovalPreview tool={tool} />
    </div>
  );
}

function ApprovalDockDecision({
  tool,
  dockRef,
  onResolveTool,
  autoDenyHint,
  pageKeys,
}: {
  tool: PendingTool;
  dockRef: RefObject<HTMLElement | null>;
  onResolveTool: ApprovalDockResolve;
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
  pageKeys: boolean;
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

  useApprovalKeys({
    card: dockRef,
    waiting: options.length > 0,
    active: pageKeys,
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
