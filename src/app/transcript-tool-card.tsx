import type { ArtifactContent } from "../../shared/agent-contract";
import type { ToolActivity } from "../backend/types";
import { defaultRulePrefix, normalizeRulePrefix } from "../../shared/command-rules";
import { compactToolCommand, compactToolText } from "../composer-utils";
import { Check, ChevronDown, ShieldCheck, Square, TerminalSquare, X } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { humanRuntimeText, toolDisplayName, toolStatusLabel } from "./format";
import { LightboxImage } from "./image-lightbox";
import { DiffView } from "./primitives";
import { summarizeTool } from "./tool-summary";
import { t } from "../i18n";
import { permissionOptionLabel } from "../../shared/permission-options";
import type { PermissionOption } from "../../shared/agent-contract";
import { describeApprovalInput } from "./approval-summary";
import { clickMayAnswer, pickedChoice } from "./approval-choice";
import {
  ActiveApprovalContext,
  ApprovalDecisionContext,
  useApprovalKeys,
  useSettledClick,
} from "./use-approval-choice";
import { AssistantNameContext } from "./assistant-name";

/** A choice's label in the window's language; a grant names the folder it covers. */
export function permissionChoiceLabel(option: PermissionOption): string {
  const grant = option.grant;
  if (grant && (option.kind === "allow_session" || option.kind === "allow_always")) {
    const always = option.kind === "allow_always";
    if (grant.scope === "folder") return always ? t`폴더 항상 허용: ${grant.target ?? ""}` : t`이 세션 동안 폴더 허용: ${grant.target ?? ""}`;
    if (grant.files) return always ? t("이 파일 항상 허용") : t("이 세션 동안 이 파일 허용");
    return always ? t("이 대상 항상 허용") : t("이 세션 동안 이 대상 허용");
  }
  return t(permissionOptionLabel(option));
}

/** Marks an approval value that was cut short, where the eye is already: the whole is behind 상세 내용 보기. */
function CutBadge() {
  return (
    <span className="tool-approval-cut" title={t("전체는 상세 내용 보기에서 확인하세요")}>
      {t("잘림")}
    </span>
  );
}

/**
 * What a waiting call would do, as its card shows it: the arguments read by their names, or the
 * command and target for a call with no arguments to read, then the diff. The approval dock above
 * the composer shows this same preview, so answering there asks about the same thing the card does.
 */
export function ToolApprovalPreview({ tool }: { tool: ToolActivity }) {
  const described =
    tool.status === "approval-required"
      ? describeApprovalInput(tool, { diffShown: Boolean(tool.diff) })
      : undefined;
  const approvalFields =
    described && (described.fields.length > 0 || described.rest.length > 0) ? described : undefined;
  const summary = summarizeTool(tool);
  return (
    <>
      {approvalFields && (
        <>
          <dl className="tool-approval-fields">
            {approvalFields.fields.map((field) => (
              <div key={field.key}>
                <dt>{field.label}</dt>
                <dd className={field.code ? "is-code" : undefined}>
                  {field.value}
                  {field.truncated && <CutBadge />}
                </dd>
              </div>
            ))}
          </dl>
          {approvalFields.rest.length > 0 && (
            <details className="tool-approval-rest">
              <summary>{t`기타 항목 ${approvalFields.rest.length}개`}</summary>
              <ul>
                {approvalFields.rest.map((entry) => (
                  <li key={entry.key}>
                    {entry.key}: {entry.value}
                    {entry.truncated && <CutBadge />}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {!approvalFields && summary.command && <code>{summary.command}</code>}
      {!approvalFields && summary.target && !tool.diff && (summary.target.path || summary.target.detail) && (
        <p className="tool-target">
          {summary.target.path && <span className="tool-target-path">{summary.target.path}</span>}
          {summary.target.detail && <span className="tool-target-detail">{summary.target.detail}</span>}
        </p>
      )}
      {tool.diff && <DiffView diff={tool.diff} path={tool.targetPath ?? summary.diffPath} />}
    </>
  );
}

export interface ApprovalOptionButtonsProps {
  options: readonly PermissionOption[];
  pickedIndex: number;
  optionRefs: RefObject<(HTMLButtonElement | null)[]>;
  onFocusOption: (option: PermissionOption) => void;
  onAnswer: (option: PermissionOption, event: ReactMouseEvent<HTMLButtonElement>) => void;
  /** The narrowest allow: its button is the emphasized one when the runtime lists another allow first. */
  allowOnce?: PermissionOption;
  /**
   * The card's keys work from the page, so it advertises them; the dock takes the same keys only
   * while focus is inside it, and does not claim a global shortcut it cannot keep.
   */
  advertiseShortcuts?: boolean;
}

/** The choices a waiting call supplies, in the runtime's order, and nothing the runtime did not send. */
export function ApprovalOptionButtons({
  options,
  pickedIndex,
  optionRefs,
  onFocusOption,
  onAnswer,
  allowOnce,
  advertiseShortcuts,
}: ApprovalOptionButtonsProps) {
  return (
    <div className="permission-options" role="group" aria-label={t("승인 선택지")}>
      {options.map((option, index) => {
        const reject = option.kind.startsWith("reject");
        const picked = index === pickedIndex;
        return (
          <button
            key={option.optionId}
            ref={(node) => {
              optionRefs.current[index] = node;
            }}
            type="button"
            data-approval-option=""
            data-key={index < 9 ? String(index + 1) : undefined}
            data-picked={picked ? "true" : undefined}
            aria-keyshortcuts={advertiseShortcuts && index < 9 ? String(index + 1) : undefined}
            tabIndex={picked ? 0 : -1}
            className={option.kind === "allow_once" || (!reject && !allowOnce) ? "button-primary" : "button-secondary"}
            onFocus={() => onFocusOption(option)}
            onClick={(event) => onAnswer(option, event)}
          >
            {permissionChoiceLabel(option)}
          </button>
        );
      })}
    </div>
  );
}

export interface ToolCardProps {
  tool: ToolActivity;
  /**
   * `comment` goes with a rejection, as what the agent should do instead. `rule`
   * also remembers the command prefix for the project, as an allow or a reject
   * rule to match the chosen option.
   */
  onResolve: (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) => void;
  onReadArtifact?: (artifactId: string) => Promise<ArtifactContent>;
  /**
   * Shown on a denied call when the current permission mode is what denied it,
   * rather than a user's own reject decision: a GJC without the approval channel
   * cannot ask anyone (README, Permission handling), so a session not in "always
   * allow" mode has every call auto-denied by GJC itself.
   */
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
  /**
   * Opens the session info panel to this call's own card, for a task/subagent
   * call -- that panel is where its step-by-step progress lives, not here.
   */
  onRevealInspector?: (toolId: string) => void;
  /** Stops a call that can stop on its own (a `!` shell command in omp's chat). */
  onStop?: (toolId: string) => void;
}

const SUBAGENT_TOOL_NAME = /^(task|subagent)$/iu;

type ToolBodyField = "input" | "output";

interface ToolBodyState {
  key: string;
  status: "loading" | "loaded" | "error";
  text?: string;
  error?: string;
}

function toolBodyKey(
  tool: ToolActivity,
  artifactId: string | undefined,
): string | undefined {
  return artifactId
    ? JSON.stringify([tool.sessionId, tool.id, artifactId])
    : undefined;
}

export function ToolCard({
  tool,
  onResolve,
  onReadArtifact,
  autoDenyHint,
  onRevealInspector,
  onStop,
}: ToolCardProps) {
  const approvalRequired = tool.status === "approval-required";
  const isSubagentCall = SUBAGENT_TOOL_NAME.test(tool.name);
  const [expanded, setExpanded] = useState(false);
  const [rejectComment, setRejectComment] = useState("");
  const [editedRulePrefix, setEditedRulePrefix] = useState<string>();
  const [pickedOption, setPickedOption] = useState<string>();
  const [inputBody, setInputBody] = useState<ToolBodyState>();
  const [outputBody, setOutputBody] = useState<ToolBodyState>();
  const [inputRetry, setInputRetry] = useState(0);
  const [outputRetry, setOutputRetry] = useState(0);
  const [manualArtifact, setManualArtifact] = useState<{
    toolKey: string;
    artifactId: string;
    artifact: ArtifactContent;
  }>();
  const [manualArtifactError, setManualArtifactError] = useState<{
    toolKey: string;
    artifactId: string;
    error: string;
  }>();
  const onReadArtifactRef = useRef(onReadArtifact);
  onReadArtifactRef.current = onReadArtifact;
  const inputKey = toolBodyKey(tool, tool.inputArtifactId);
  const outputKey = toolBodyKey(tool, tool.outputArtifactId);
  const toolKey = JSON.stringify([tool.sessionId, tool.id]);
  const bodyIdentityRef = useRef({ inputKey, outputKey, expanded });
  bodyIdentityRef.current = { inputKey, outputKey, expanded };
  const manualArtifactRequestRef = useRef(0);
  const manualToolKeyRef = useRef(toolKey);
  manualToolKeyRef.current = toolKey;
  const manualArtifactIdsRef = useRef(new Set(tool.artifactRefs ?? []));
  manualArtifactIdsRef.current = new Set(tool.artifactRefs ?? []);
  const manualExpandedRef = useRef(expanded);
  manualExpandedRef.current = expanded;
  const retryVersionRef = useRef({ input: 0, output: 0 });
  const cardRef = useRef<HTMLElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeApprovalId = useContext(ActiveApprovalContext);
  const decisionSurface = useContext(ApprovalDecisionContext);
  const dockOwns = approvalRequired && decisionSurface === "dock";
  const agentName = useContext(AssistantNameContext) || t("에이전트");
  const command = tool.command ? compactToolCommand(tool.command) : undefined;
  const rulableCommand = tool.name === "bash" ? command?.fullText : undefined;
  const rulePrefix = editedRulePrefix ?? (rulableCommand ? defaultRulePrefix(rulableCommand) : "");
  const validRulePrefix = normalizeRulePrefix(rulePrefix);
  const options = tool.permissionOptions ?? [];
  const pickedIndex = pickedChoice(options, pickedOption);
  const settledClick = useSettledClick(cardRef, approvalRequired);
  useApprovalKeys({
    card: cardRef,
    waiting: approvalRequired && !dockOwns,
    active: activeApprovalId === tool.id,
    count: options.length,
    current: () => pickedIndex,
    pick: (index) => {
      const option = options[index];
      if (!option) return;
      setPickedOption(option.optionId);
      optionRefs.current[index]?.focus();
    },
  });
  const allowOnce = tool.permissionOptions?.find((option) => option.kind === "allow_once");
  const rejectOnce = tool.permissionOptions?.find((option) => option.kind === "reject_once");
  const output = tool.output
    ? compactToolText(humanRuntimeText(tool.output))
    : undefined;
  const summary = summarizeTool(tool);
  const currentInputBody = inputBody?.key === inputKey ? inputBody : undefined;
  const currentOutputBody = outputBody?.key === outputKey ? outputBody : undefined;
  const currentManualArtifact =
    manualArtifact?.toolKey === toolKey &&
    manualArtifactIdsRef.current.has(manualArtifact.artifactId)
      ? manualArtifact
      : undefined;
  const currentManualArtifactError =
    manualArtifactError?.toolKey === toolKey &&
    manualArtifactIdsRef.current.has(manualArtifactError.artifactId)
      ? manualArtifactError
      : undefined;
  const hasDetails = Boolean(
    command?.fullText ||
      output?.fullText ||
      tool.inputArtifactId ||
      tool.outputArtifactId,
  );

  useEffect(() => {
    if (!expanded) return;
    const readArtifact = onReadArtifactRef.current;
    if (!readArtifact) return;

    let active = true;
    const started: { field: ToolBodyField; key: string }[] = [];
    const start = (
      field: ToolBodyField,
      artifactId: string | undefined,
      key: string | undefined,
      retryVersion: number,
      state: ToolBodyState | undefined,
      setState: (state: ToolBodyState | undefined) => void,
    ) => {
      if (!artifactId || !key) return;
      const retryRequested = retryVersion !== retryVersionRef.current[field];
      retryVersionRef.current[field] = retryVersion;
      if (
        !retryRequested &&
        state?.key === key &&
        (state.status === "loaded" || state.status === "error" || state.status === "loading")
      ) {
        return;
      }

      started.push({ field, key });
      setState({ key, status: "loading" });
      void readArtifact(artifactId)
        .then((content) => {
          const currentKey =
            bodyIdentityRef.current[field === "input" ? "inputKey" : "outputKey"];
          if (!active || !bodyIdentityRef.current.expanded || currentKey !== key) return;
          setState({ key, status: "loaded", text: content.text });
        })
        .catch((error: unknown) => {
          const currentKey =
            bodyIdentityRef.current[field === "input" ? "inputKey" : "outputKey"];
          if (!active || !bodyIdentityRef.current.expanded || currentKey !== key) return;
          setState({
            key,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };

    start("input", tool.inputArtifactId, inputKey, inputRetry, inputBody, setInputBody);
    start("output", tool.outputArtifactId, outputKey, outputRetry, outputBody, setOutputBody);

    return () => {
      active = false;
      for (const { field, key } of started) {
        const setState = field === "input" ? setInputBody : setOutputBody;
        setState((current) =>
          current?.key === key && current.status === "loading" ? undefined : current,
        );
      }
    };
  }, [
    expanded,
    tool.sessionId,
    tool.id,
    tool.inputArtifactId,
    tool.outputArtifactId,
    inputKey,
    outputKey,
    inputRetry,
    outputRetry,
  ]);

  const openBodyArtifact = (field: ToolBodyField) => {
    const state = field === "input" ? currentInputBody : currentOutputBody;
    const isExpandedLoadActive = expanded && state?.status === "loading";
    setExpanded(true);
    if (state?.status === "loaded" || isExpandedLoadActive) return;
    if (field === "input") setInputRetry((retry) => retry + 1);
    else setOutputRetry((retry) => retry + 1);
  };

  const readManualArtifact = (artifactId: string) => {
    const readArtifact = onReadArtifactRef.current;
    if (!readArtifact) return;
    const request = ++manualArtifactRequestRef.current;
    const requestToolKey = toolKey;
    const wasExpanded = expanded;
    setManualArtifact(undefined);
    setManualArtifactError(undefined);
    void readArtifact(artifactId)
      .then((artifact) => {
        if (
          request !== manualArtifactRequestRef.current ||
          requestToolKey !== manualToolKeyRef.current ||
          !manualArtifactIdsRef.current.has(artifactId) ||
          wasExpanded !== manualExpandedRef.current
        ) {
          return;
        }
        setManualArtifact({ toolKey: requestToolKey, artifactId, artifact });
      })
      .catch((error: unknown) => {
        if (
          request !== manualArtifactRequestRef.current ||
          requestToolKey !== manualToolKeyRef.current ||
          !manualArtifactIdsRef.current.has(artifactId) ||
          wasExpanded !== manualExpandedRef.current
        ) {
          return;
        }
        setManualArtifactError({
          toolKey: requestToolKey,
          artifactId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };
  return (
    <>
      <div className="activity-progress">
        <strong>{agentName}</strong>
        <span>{tool.description}</span>
      </div>
      <article
        ref={cardRef}
        className={`tool-card ${approvalRequired ? "tool-card--approval" : ""}`}
      >
        <header>
          <span className="tool-icon">
            <TerminalSquare size={16} />
          </span>
          <span>
            <strong>
              {toolDisplayName(tool.name)}
              {tool.userShell && (
                <em className="tool-user-shell" title={t("입력창에서 직접 실행한 셸 명령")}>
                  {tool.userShell.excludedFromContext ? t("직접 실행 · 컨텍스트 제외") : t("직접 실행")}
                </em>
              )}
            </strong>
            <small>{tool.description}</small>
          </span>
          {tool.stoppable && tool.status === "running" && onStop ? (
            <span className="tool-head-actions">
              <button type="button" className="tool-stop" title={t("이 명령만 멈춥니다")} onClick={() => onStop(tool.id)}>
                <Square size={10} aria-hidden="true" /> {t("중지")}
              </button>
              <span className={`tool-status tool-status--${tool.status}`}>{toolStatusLabel(tool.status)}</span>
            </span>
          ) : (
            <span className={`tool-status tool-status--${tool.status}`}>
              {toolStatusLabel(tool.status)}
            </span>
          )}
        </header>
        {isSubagentCall && onRevealInspector && (
          <button
            type="button"
            className="tool-reveal-inspector"
            onClick={() => onRevealInspector(tool.id)}
          >
            {t("세션 정보에서 보기")} </button>
        )}
        {tool.subagents && tool.subagents.length > 0 && (
          <div className="tool-full-details">
            <section>
              <strong>{t("요청된 서브에이전트")}</strong>
              {/* What the call asked for, not what those agents are doing now: their
                  status is inferred from the parent and is not authoritative here. */}
              {tool.subagents.map((subagent) => (
                <p key={subagent.id}>
                  {subagent.label}
                  {subagent.role ? ` · ${subagent.role}` : ""}
                  {subagent.objective ? ` — ${subagent.objective}` : ""}
                </p>
              ))}
            </section>
          </div>
        )}
        <ToolApprovalPreview tool={tool} />
        {tool.images?.map((image, index) => (
          <LightboxImage
            key={`${tool.id}-image-${index}`}
            className="tool-image"
            src={image.dataUrl}
            alt={tool.targetPath ?? t("도구가 읽은 이미지")}
          />
        ))}
        {summary.output?.text && (
          <div className="tool-output-preview">
            {summary.output.omittedLines > 0 && (
              <small>{t("앞부분")} {summary.output.omittedLines}{t("줄 생략")}</small>
            )}
            <pre>{summary.output.text}</pre>
          </div>
        )}
        {tool.durationMs !== undefined && (tool.status === "completed" || tool.status === "failed") && (
          <p className={`tool-card-footer tool-card-footer--${tool.status}`}>
            {tool.status === "completed" ? <Check size={11} aria-hidden="true" /> : <X size={11} aria-hidden="true" />}
            {tool.status === "completed" ? t("완료") : t("실패")}
            <span>{formatToolDuration(tool.durationMs)}</span>
          </p>
        )}
        {hasDetails && (
          <button
            className="tool-expand"
            type="button"
            onClick={() => {
              if (expanded) manualArtifactRequestRef.current += 1;
              setExpanded(!expanded);
            }}
          >
            {expanded ? t("상세 내용 닫기") : t("상세 내용 보기")}{" "}
            <ChevronDown size={12} />
          </button>
        )}
        {expanded && (
          <div className="tool-full-details">
            {(command?.fullText || tool.inputArtifactId) && (
              <section>
                <strong>{t("입력")}</strong>
                {tool.inputArtifactId ? (
                  currentInputBody?.status === "loaded" ? (
                    <pre>{currentInputBody.text}</pre>
                  ) : currentInputBody?.status === "error" ? (
                    <>
                      <small className="artifact-error">
                        {t("입력 원문을 불러오지 못했습니다: {0}", {
                          0: currentInputBody.error ?? t("읽을 수 없음"),
                        })}
                      </small>
                      <button
                        type="button"
                        className="tool-body-retry tool-body-retry--input"
                        onClick={() => setInputRetry((retry) => retry + 1)}
                      >
                        {t("입력 원문 다시 시도")}
                      </button>
                    </>
                  ) : (
                    <small>{t("입력 원문 불러오는 중…")}</small>
                  )
                ) : (
                  command?.fullText && <pre>{command.fullText}</pre>
                )}
              </section>
            )}
            {(output?.fullText || tool.outputArtifactId) && (
              <section>
                <strong>{t("출력")}</strong>
                {tool.outputArtifactId ? (
                  currentOutputBody?.status === "loaded" ? (
                    <pre>{currentOutputBody.text}</pre>
                  ) : currentOutputBody?.status === "error" ? (
                    <>
                      <small className="artifact-error">
                        {t("출력 원문을 불러오지 못했습니다: {0}", {
                          0: currentOutputBody.error ?? t("읽을 수 없음"),
                        })}
                      </small>
                      <button
                        type="button"
                        className="tool-body-retry tool-body-retry--output"
                        onClick={() => setOutputRetry((retry) => retry + 1)}
                      >
                        {t("출력 원문 다시 시도")}
                      </button>
                    </>
                  ) : (
                    <small>{t("출력 원문 불러오는 중…")}</small>
                  )
                ) : (
                  output?.fullText && <pre>{output.fullText}</pre>
                )}
              </section>
            )}
          </div>
        )}
        {(tool.inputArtifactId ||
          tool.outputArtifactId ||
          tool.artifactRefs?.length) && (
          <div className="artifact-links">
            {tool.inputArtifactId && (
              <button
                type="button"
                onClick={() => openBodyArtifact("input")}
              >
                {t("입력 원문")}
              </button>
            )}
            {tool.outputArtifactId && (
              <button
                type="button"
                onClick={() => openBodyArtifact("output")}
              >
                {t("출력 원문")}
              </button>
            )}
            {(tool.artifactRefs ?? [])
              .filter(
                (id) => id !== tool.inputArtifactId && id !== tool.outputArtifactId,
              )
              .map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => readManualArtifact(id)}
                >
                  {id.startsWith("artifact://") ? id : `artifact://${id}`}
                </button>
              ))}
          </div>
        )}
        {currentManualArtifactError && (
          <small className="artifact-error">{currentManualArtifactError.error}</small>
        )}
        {currentManualArtifact && (
          <div className="tool-full-details">
            <section>
              <strong>
                Artifact {currentManualArtifact.artifact.artifactId}{" "}
                {currentManualArtifact.artifact.complete ? "" : t("(미완료)")}
              </strong>
              <pre>{currentManualArtifact.artifact.text}</pre>
              <small>
                {currentManualArtifact.artifact.complete
                  ? t("전체 내용")
                  : t`일부만 로드됨 · ${currentManualArtifact.artifact.totalBytes} bytes`}
              </small>
            </section>
          </div>
        )}
        {autoDenyHint && (
          <footer className="tool-card-auto-deny">
            <span>
              <ShieldCheck size={14} /> {autoDenyHint.message}
            </span>
            {autoDenyHint.onOpenSettings && (
              <button
                type="button"
                className="button-secondary"
                onClick={autoDenyHint.onOpenSettings}
              >
                {t("설정 열기")} </button>
            )}
          </footer>
        )}
        {tool.autoDecision && (
          <footer className="tool-card-auto-decision">
            <span>
              <ShieldCheck size={14} />{" "}
              {tool.autoDecision.decision === "allow"
                ? t("프로젝트 규칙 \"{0}\"로 자동 허용됨", { 0: tool.autoDecision.prefix })
                : t("프로젝트 규칙 \"{0}\"로 자동 거절됨", { 0: tool.autoDecision.prefix })}
            </span>
          </footer>
        )}
        {dockOwns && (
          <footer className="tool-card-approval">
            <span>
              <ShieldCheck size={14} /> {t("입력창 아래 승인 패널에서 결정")}
            </span>
          </footer>
        )}
        {approvalRequired && !dockOwns && (
          <footer className="tool-card-approval">
            <span>
              <ShieldCheck size={14} /> {t("승인이 필요합니다")}{" "}
              {options.length > 1 && (
                <small className="permission-keys" aria-hidden="true">
                  {t`1–${String(Math.min(options.length, 9))} 선택 · ↑↓ 이동 · Enter 확인`}
                </small>
              )}
            </span>
            {/* Only a key or a click picks: nothing here listens for the pointer passing over. */}
            <ApprovalOptionButtons
              options={options}
              pickedIndex={pickedIndex}
              optionRefs={optionRefs}
              allowOnce={allowOnce}
              advertiseShortcuts
              onFocusOption={(option) => setPickedOption(option.optionId)}
              onAnswer={(option, event) => {
                if (!clickMayAnswer(event.detail, settledClick())) return;
                const reject = option.kind.startsWith("reject");
                onResolve(tool.id, option.optionId, reject ? rejectComment.trim() || undefined : undefined);
              }}
            />
          </footer>
        )}
        {approvalRequired && !dockOwns && tool.permissionOptions?.some((option) => option.kind.startsWith("reject")) && (
          <footer className="tool-card-reject-comment">
            <input
              value={rejectComment}
              maxLength={4096}
              aria-label={t("거절할 때 에이전트에게 남길 말")}
              placeholder={t("거절할 때 에이전트에게 남길 말 (선택)")}
              onChange={(event) => setRejectComment(event.target.value)}
            />
          </footer>
        )}
        {approvalRequired && !dockOwns && rulableCommand && (allowOnce || rejectOnce) && (
          <footer className="tool-card-rule">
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
                  onResolve(tool.id, allowOnce.optionId, undefined, { prefix: validRulePrefix })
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
                  onResolve(tool.id, rejectOnce.optionId, rejectComment.trim() || undefined, { prefix: validRulePrefix })
                }
              >
                {t("앞부분 항상 거부")}
              </button>
            )}
          </footer>
        )}
      </article>
    </>
  );
}

/** A call's run time as its card's footer says it: 0.03s, 4.2s, 1m 5s. */
function formatToolDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
