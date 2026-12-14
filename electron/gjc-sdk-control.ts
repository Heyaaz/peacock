import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentSession, MessageDelivery, NoticeActivity, QueuedMessage, ToolActivity, TranscriptItem } from "../shared/agent-contract.js";
import { envelopeResult, freshOperationRef, GjcSdkCli, isSessionUnreachable } from "./gjc-sdk-cli.js";
import { ImagePromptNotSentError, promptWithImages, readUploadImages } from "./gjc-sdk-image-prompt.js";
import {
  attachedPathsText,
  brokerFailureMessage,
  busyPromptError,
  cancelledOperationError,
  LIVE_TOOL_STATUSES,
  messageTextWithFiles,
  normalizeQueuedRequestText,
  nowLabel,
  OwnedStopUnavailableError,
  PROMPT_NOT_EXECUTED_MESSAGE,
  promptPreflightNotExecutedError,
  promptPreflightNotExecutedReceipt,
  requestFailureDetail,
  ResolvedMessageInput,
  SendMessageOptions,
  SHARED_ROUTE_UNAVAILABLE_MESSAGE,
  uncertainAfterSendError,
} from "./gjc-sdk-foundation.js";

export const COMPACTION_TIMEOUT_MS = 300_000;

export const REQUEST_OUTCOME_RECONCILIATION_BUDGET_MS = 20_000;

export const REQUEST_OUTCOME_RECONCILIATION_INTERVAL_MS = 1_000;

export const REQUEST_OUTCOME_QUERY_TIMEOUT_MS = 2_000;

export type SdkControlOperation =
  | "turn.prompt"
  | "turn.steer"
  | "turn.follow_up"
  | "turn.abort"
  | "skill.invoke"
  | "queue.message.remove"
  | "compaction.run"
  | "mode.goal.operate"
  | "mode.plan.set"
  | "thinking.set"
  | "thinking.cycle"
  | "model.profile.set"
  | "model.set"
  | "permission_mode.set"
  | "config.patch"
  | "service_tier.set"
  | "session.export_html"
  | "context.clear"
  | "session.rename"
  | "session.cwd.move"
  | "retry.last"
  | "retry.now"
  | "retry.abort"
  | "compaction.auto.set"
  | "retry.auto.set"
  | "bash.background"
  | "runtime.reload"
  | "auth.login"
  | "btw.ask"
  | "ask.answer"
  | "workflow.gate_answer";

export type PromptSettlementKind = "prompt" | "skill";

export interface SkillInvocation {
  name: string;
  args: string;
}

export function parseSkillInvocation(text: string): SkillInvocation | undefined {
  const match = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  return match ? { name: match[1]!, args: (match[2] ?? "").trim() } : undefined;
}

export interface ControlHost {
  readonly sessions: Map<string, AgentSession>;
  persistedCompactionCount(
    sessionId: string,
  ): Promise<number | undefined>;
  readonly compactingSessions: Set<string>;
  readonly compactionStartedAt: Map<string, number>;
  readonly compactionRecordBaseline: Map<string, number>;
  patchSessionRuntime(
    sessionId: string,
    patch: Partial<
      Pick<
        AgentSession,
        | "phase"
        | "status"
        | "mode"
        | "model"
        | "modelDisplay"
        | "thinking"
        | "serviceTier"
        | "usagePercent"
        | "usagePending"
      >
    >,
  ): void;
  controlSession(
    sessionId: string,
    operation: SdkControlOperation,
    input: Record<string, unknown>,
    options?: { confirm?: boolean; idempotencyKey?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown> | undefined>;
  refreshContextUsage(
    sessionId: string,
    options?: { force?: boolean },
  ): Promise<void>;
  readonly echoedPromptTexts: Map<string, string[]>;
  readonly locallyAbortedSessions: Set<string>;
  appendLocalUserMessage(
    sessionId: string,
    text: string,
    input: ResolvedMessageInput,
  ): void;
  readonly pendingSteers: Map<string, Promise<MessageDelivery>>;
  ensureAttached(
    sessionId: string,
    replay: boolean,
  ): Promise<void>;
  readonly terminalOnlySessions: Set<string>;
  requireCli(): Promise<GjcSdkCli>;
  repoFor(sessionId: string): string;
  sdkOperations(sessionId: string): Promise<Set<string>>;
  markTerminalOnly(sessionId: string): void;
  querySessionItems(
    sessionId: string,
    query: string,
    input?: Record<string, unknown>,
    options?: { strict?: boolean },
  ): Promise<unknown[]>;
  readonly flushingSessions: Set<string>;
  discoveredRunState(
    sessionId: string,
  ): Promise<AgentSession["status"] | undefined>;
  updateSessionStatus(
    sessionId: string,
    status: AgentSession["status"],
    options?: { announce?: boolean },
  ): void;
  executeSdkSlashCommand(
    sessionId: string,
    input: ResolvedMessageInput,
    options?: SendMessageOptions,
  ): Promise<boolean>;
  readonly activePromptSessions: Set<string>;
  readonly generation: number;
  readonly activePromptAdmissions: Map<string, symbol>;
  currentRunRevision(sessionId: string): number;
  readonly activeAssistantMessages: Map<string, string>;
  finalizeThought(sessionId: string): void;
  awaitPromptSettlement(
    sessionId: string,
    operationRef: string,
    isCurrent?: () => boolean,
    kind?: PromptSettlementKind,
  ): Promise<
    | "terminal"
    | "unknown"
    | { kind: "not_executed"; detail: string }
  >;
  finalizeAssistantMessage(sessionId: string): void;
  nextLocalId: number;
  appendTranscript(item: TranscriptItem): void;
  emitActivity(
    sessionId: string,
    category: Extract<AgentEvent, { type: "session.activity" }>["category"],
  ): void;
  readonly disposed: boolean;
  republishRunState(sessionId: string): Promise<void>;
  readonly cancellationWatermarks: Map<string, number>;
  readonly cancellationPromises: Map<string, Promise<void>>;
  readonly cancellingSessions: Set<string>;
  fireAbort(sessionId: string): Promise<StopOutcome>;
  finalizeAllMessages(sessionId: string): void;
  readonly toolSnapshots: Map<string, Map<string, ToolActivity>>;
  readonly emitEvent: (event: AgentEvent) => void;
  settleOpenQuestions(
    sessionId: string,
    status: "cancelled" | "timeout",
  ): void;
  cancelPermissionsForSession(sessionId: string): void;
  readonly liveRunningSessions: Set<string>;
  readonly liveRunningDigests: Map<string, number>;
  readonly liveEvidenceAt: Map<string, number>;
  readonly transcriptRunningSessions: Set<string>;
  readonly workingPhaseSessions: Set<string>;
  readonly runtimeIdleSessions: Set<string>;
  readonly pendingAsyncWorkSessions: Map<string, string[]>;
  readonly discoveredRunStates: Map<string, { size: number; status: AgentSession["status"]; runningJobIds?: string[] }>;
  readonly transcripts: Map<string, TranscriptItem[]>;
}

export async function compactSession(host: ControlHost, sessionId: string): Promise<void> {
  const statusBefore = host.sessions.get(sessionId)?.status;
  const baseline = await host.persistedCompactionCount(sessionId);
  host.compactingSessions.add(sessionId);
  host.compactionStartedAt.delete(sessionId);
  if (baseline === undefined)
    host.compactionRecordBaseline.delete(sessionId);
  else host.compactionRecordBaseline.set(sessionId, baseline);
  host.patchSessionRuntime(sessionId, {
    phase: "compacting",
    status: "running",
  });
  try {
    await host.controlSession(sessionId, "compaction.run", {}, {
      timeoutMs: COMPACTION_TIMEOUT_MS,
    });
    host.patchSessionRuntime(sessionId, {
      usagePercent: undefined,
      usagePending: true,
    });
    await host.refreshContextUsage(sessionId, { force: true });
  } catch (error) {
    if (uncertainAfterSendError(error)) {
      host.patchSessionRuntime(sessionId, {
        usagePercent: undefined,
        usagePending: true,
      });
      return;
    }
    host.compactingSessions.delete(sessionId);
    host.compactionRecordBaseline.delete(sessionId);
    host.compactionStartedAt.delete(sessionId);
    host.patchSessionRuntime(sessionId, {
      phase: undefined,
      ...(statusBefore && statusBefore !== "running"
        ? { status: statusBefore }
        : {}),
    });
    throw error;
  }
}

function replacePromptEcho(host: ControlHost, sessionId: string, shown: string, sent: string): void {
  const echoes = host.echoedPromptTexts.get(sessionId);
  const index = echoes?.indexOf(normalizeQueuedRequestText(shown)) ?? -1;
  if (echoes && index >= 0) echoes[index] = normalizeQueuedRequestText(sent);
}

export function consumePromptEcho(host: ControlHost, sessionId: string, text: string): boolean {
  const echoes = host.echoedPromptTexts.get(sessionId);
  if (!echoes?.length) return false;
  const normalized = normalizeQueuedRequestText(text);
  const index = echoes.indexOf(normalized);
  if (index < 0) return false;
  echoes.splice(index, 1);
  if (echoes.length === 0) host.echoedPromptTexts.delete(sessionId);
  return true;
}

export async function steerSession(
  host: ControlHost,
  sessionId: string,
  input: ResolvedMessageInput,
  options?: { echo?: boolean },
): Promise<MessageDelivery> {
  host.locallyAbortedSessions.delete(sessionId);
  const text = messageTextWithFiles(input)
    .replace(/^\/steer(?:\s+|$)/u, "")
    .trim();
  if (!text) throw new Error("Steering instructions are required");
  if (options?.echo !== false) host.appendLocalUserMessage(sessionId, text, input);
  const clientRef = `gajae-steer-${randomUUID()}`;
  const pending = (async (): Promise<MessageDelivery> => {
    let receipt: Record<string, unknown> | undefined;
    try {
      receipt = await host.controlSession(sessionId, "turn.steer", {
        text,
        clientRef,
      });
    } catch (error) {
      if (!promptPreflightNotExecutedError(error)) throw error;
      return {
        kind: "not_executed",
        detail: error.message,
      };
    }
    if (receipt?.accepted === false || receipt?.status === "rejected") {
      if (promptPreflightNotExecutedReceipt(receipt))
        return {
          kind: "not_executed",
          detail: requestFailureDetail(receipt, "GJC rejected the steering request."),
        };
      throw new Error(
        requestFailureDetail(receipt, "GJC rejected the steering request."),
      );
    }
    const status = await reconcileRequestQuery(host,
      sessionId,
      "turn.steer_status",
      { clientRef },
      (record) =>
        record.status === "accepted" ||
        record.status === "rejected" ||
        record.status === "unknown" ||
        (record.status === "uncertain" &&
          typeof record.terminalAt === "number"),
    );
    if (status?.status === "rejected") {
      if (promptPreflightNotExecutedReceipt(status))
        return {
          kind: "not_executed",
          detail: requestFailureDetail(status, "GJC rejected the steering request."),
        };
      throw new Error(
        requestFailureDetail(status, "GJC rejected the steering request."),
      );
    }
    return "steer";
  })();
  const previous = host.pendingSteers.get(sessionId);
  const chained = previous
    ? previous.then(
        () => pending,
        () => pending,
      )
    : pending;
  host.pendingSteers.set(sessionId, chained);
  try {
    return await pending;
  } finally {
    if (host.pendingSteers.get(sessionId) === chained)
      host.pendingSteers.delete(sessionId);
  }
}

export async function queueFollowUp(
  host: ControlHost,
  sessionId: string,
  input: ResolvedMessageInput,
): Promise<MessageDelivery> {
  host.locallyAbortedSessions.delete(sessionId);
  const text = messageTextWithFiles(input);
  if (!text) throw new Error("Follow-up text is required");
  try {
    await host.ensureAttached(sessionId, false);
  } catch {
    if (
      !host.terminalOnlySessions.has(sessionId) ||
      host.sessions.get(sessionId)?.ownership !== "external"
    )
      throw new Error("세션 제어 상태를 확인할 수 없어 후속 메시지를 보내지 않았습니다.");
  }
  let receipt: Record<string, unknown> | undefined;
  try {
    receipt = await host.controlSession(sessionId, "turn.follow_up", {
      text,
    });
  } catch (error) {
    if (!promptPreflightNotExecutedError(error)) throw error;
    return {
      kind: "not_executed",
      detail: error.message,
    };
  }
  if (receipt?.accepted === false || receipt?.status === "rejected") {
    if (promptPreflightNotExecutedReceipt(receipt))
      return {
        kind: "not_executed",
        detail: requestFailureDetail(receipt, "GJC rejected the follow-up request."),
      };
    throw new Error(
      requestFailureDetail(receipt, "GJC rejected the follow-up request."),
    );
  }
  const commandId = receipt?.commandId;
  const turnId = receipt?.turnId;
  if (typeof commandId !== "string" || typeof turnId !== "string")
    return "prompt";
  const result = await reconcileRequestQuery(host,
    sessionId,
    "turn.result",
    { kind: "prompt", commandId, turnId },
    (record) =>
      record.status === "terminal_ok" ||
      record.status === "failed" ||
      record.status === "unknown",
  );
  if (result?.status === "failed") {
    if (result.startedAt === undefined)
      return {
        kind: "not_executed",
        detail: requestFailureDetail(
          result,
          "GJC confirmed that the follow-up failed before execution.",
        ),
      };
    if (typeof result.startedAt !== "number" || !Number.isFinite(result.startedAt))
      return "prompt";
    throw new Error(
      requestFailureDetail(
        result,
        "GJC reported a follow-up failure after execution started.",
      ),
    );
  }
  return "prompt";
}

export async function controlSession(
  host: ControlHost,
  sessionId: string,
  operation: SdkControlOperation,
  input: Record<string, unknown>,
  options?: { confirm?: boolean; idempotencyKey?: string; timeoutMs?: number },
): Promise<Record<string, unknown> | undefined> {
  const cli = await host.requireCli();
  const idempotencyKey =
    options?.idempotencyKey ??
    (operation === "turn.abort" && input.mode === "terminal"
      ? `gajae-abort-${randomUUID()}`
      : undefined);
  try {
    return await cli.rawControl(sessionId, operation, input, {
      repo: host.repoFor(sessionId),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      confirm: options?.confirm === true || input.operator === true,
    });
  } catch (error) {
    if (busyPromptError(error)) throw error;
    if (isSessionUnreachable(error)) {
      if (operation === "turn.abort" && input.operator === true) {
        try {
          await cli.queryItems(sessionId, "session.metadata", {}, { repo: host.repoFor(sessionId) });
        } catch {
          host.markTerminalOnly(sessionId);
          throw new Error(SHARED_ROUTE_UNAVAILABLE_MESSAGE);
        }
        host.terminalOnlySessions.delete(sessionId);
        throw new OwnedStopUnavailableError();
      }
      host.markTerminalOnly(sessionId);
      throw new Error(SHARED_ROUTE_UNAVAILABLE_MESSAGE);
    }
    throw new Error(brokerFailureMessage(error));
  }
}

export async function listQueuedMessages(host: ControlHost, sessionId: string): Promise<QueuedMessage[]> {
  try {
    const queued: QueuedMessage[] = [];
    for (const row of await host.querySessionItems(
      sessionId,
      "queue.messages.list",
      {},
      { strict: true },
    )) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const value = row as Record<string, unknown>;
      if (typeof value.id !== "string" || typeof value.text !== "string")
        continue;
      const mode = value.mode === "steer" ? "steer" : "followUp";
      queued.push({
        id: value.id,
        text: value.text,
        mode,
        label:
          typeof value.label === "string" && value.label
            ? value.label
            : mode === "steer"
              ? "Steer"
              : "Queued",
      });
    }
    return queued;
  } catch {
    return [];
  }
}

export async function controlRetry(
  host: Pick<ControlHost, "controlSession">,
  sessionId: string,
  action: "now" | "abort",
): Promise<void> {
  try {
    await host.controlSession(sessionId, action === "now" ? "retry.now" : "retry.abort", {});
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "retry_not_pending") return;
    throw error;
  }
}

export async function flushQueuedNow(host: ControlHost, sessionId: string): Promise<boolean> {
  if (host.flushingSessions.has(sessionId)) return true;
  host.flushingSessions.add(sessionId);
  try {
    const pendingSteer = host.pendingSteers.get(sessionId);
    if (pendingSteer) await pendingSteer.catch(() => undefined);
    let stopped = false;
    try {
      stopped = (await abortOwnedThroughControl(host, sessionId)) === "stopped";
    } catch (error) {
      if (!(error instanceof OwnedStopUnavailableError)) throw error;
    }
    const status = stopped
      ? "idle"
      : (await host.discoveredRunState(sessionId)) ?? host.sessions.get(sessionId)?.status ?? "idle";
    host.updateSessionStatus(sessionId, status, {
      announce: false,
    });
    return true;
  } catch (error) {
    if (uncertainAfterSendError(error) || cancelledOperationError(error)) {
      host.updateSessionStatus(sessionId, "running");
      return true;
    }
    throw error;
  } finally {
    host.flushingSessions.delete(sessionId);
  }
}

export async function sendMessage(
  host: ControlHost,
  sessionId: string,
  input: ResolvedMessageInput,
  options?: SendMessageOptions,
): Promise<MessageDelivery> {
  host.locallyAbortedSessions.delete(sessionId);
  if (await host.executeSdkSlashCommand(sessionId, input, options))
    return "prompt";
  const value = input.text.trim();
  if (/^\/steer(?:\s+|$)/u.test(value)) {
    return await steerSession(host, sessionId, input);
  }
  const bare = value.replace(/^\/queue(?:\s+|$)/u, "").trim();
  const promptText = bare + attachedPathsText(input);
  if (!promptText) return "prompt";
  const session = host.sessions.get(sessionId);
  if (
    host.activePromptSessions.has(sessionId) ||
    session?.status === "running"
  ) {
    return await steerSession(host, sessionId, { ...input, text: bare });
  }
  const uploadImages =
    input.images.length > 0 && (await host.sdkOperations(sessionId)).has("turn.image.begin")
      ? await readUploadImages(input.images)
      : undefined;
  const skill =
    input.images.length === 0 &&
    input.files.length === 0 &&
    (await host.sdkOperations(sessionId)).has("skill.invoke")
      ? parseSkillInvocation(bare)
      : undefined;
  const sentText = uploadImages ? bare + attachedPathsText({ ...input, images: [] }) : promptText;
  const admission = Symbol(sessionId);
  const admissionGeneration = host.generation;
  host.activePromptAdmissions.set(sessionId, admission);
  host.activePromptSessions.add(sessionId);
  const settleNotExecuted = async (detail: string): Promise<MessageDelivery> => {
    if (host.activePromptAdmissions.get(sessionId) !== admission)
      return "prompt";
    const settlementGeneration = host.generation;
    const settlementRevision = host.currentRunRevision(sessionId);
    host.activePromptAdmissions.delete(sessionId);
    host.activePromptSessions.delete(sessionId);
    const runState = await host.discoveredRunState(sessionId);
    if (
      runState !== undefined &&
      host.activePromptAdmissions.get(sessionId) === undefined &&
      settlementGeneration === host.generation &&
      settlementRevision === host.currentRunRevision(sessionId)
    )
      host.updateSessionStatus(sessionId, runState, { announce: false });
    return { kind: "not_executed", detail };
  };

  host.activeAssistantMessages.delete(sessionId);
  host.finalizeThought(sessionId);
  host.appendLocalUserMessage(sessionId, sentText, input);
  host.updateSessionStatus(sessionId, "running");

  try {
    const cli = await host.requireCli();
    await host.ensureAttached(sessionId, false);
    const operationRef = freshOperationRef();
    let accepted: Awaited<ReturnType<GjcSdkCli["send"]>> | undefined;
    let uncertain = false;
    try {
      if (skill) {
        const receipt = await host.controlSession(sessionId, "skill.invoke", {
          ...skill,
          clientRef: operationRef,
        });
        if (receipt?.accepted === false || receipt?.status === "rejected") {
          const detail = requestFailureDetail(receipt, "GJC rejected the skill request.");
          if (promptPreflightNotExecutedReceipt(receipt))
            return await settleNotExecuted(detail);
          throw new Error(detail);
        }
        accepted = { operationRef, status: "accepted" };
      } else if (uploadImages) {
        try {
          const receipt = await promptWithImages(
            { executable: cli.executable, env: cli.env, cwd: host.repoFor(sessionId) },
            sessionId,
            { text: sentText, clientRef: operationRef, images: uploadImages },
          );
          accepted = { operationRef, status: "accepted", ...receipt };
        } catch (error) {
          if (!(error instanceof ImagePromptNotSentError)) throw error;
          replacePromptEcho(host, sessionId, sentText, promptText);
          accepted = await cli.send(sessionId, promptText, {
            repo: host.repoFor(sessionId),
            opRef: freshOperationRef(),
          });
        }
      } else {
        accepted = await cli.send(sessionId, promptText, {
          repo: host.repoFor(sessionId),
          opRef: operationRef,
        });
      }
    } catch (error) {
      if (!uncertainAfterSendError(error)) throw error;
      uncertain = true;
    }
    const settledOperationRef = accepted?.operationRef ?? operationRef;
    const settlement =
      accepted?.status === "failed"
        ? {
            kind: "not_executed" as const,
            detail: "GJC rejected the prompt",
          }
        : await host.awaitPromptSettlement(
            sessionId,
            settledOperationRef,
            () => host.activePromptAdmissions.get(sessionId) === admission,
            skill ? "skill" : "prompt",
          );
    if (settlement === "unknown" && uncertain) {
      if (host.activePromptAdmissions.get(sessionId) === admission)
        host.updateSessionStatus(sessionId, "running");
      return "prompt";
    }
    if (typeof settlement === "object") {
      return await settleNotExecuted(settlement.detail);
    }
    if (settlement === "unknown") {
      if (host.activePromptAdmissions.get(sessionId) === admission)
        host.updateSessionStatus(sessionId, "running");
      return "prompt";
    }
    if (host.activePromptAdmissions.get(sessionId) !== admission)
      return "prompt";
    host.finalizeThought(sessionId);
    host.finalizeAssistantMessage(sessionId);
    await host.refreshContextUsage(sessionId, { force: true });
    const settlementGeneration = host.generation;
    const settlementRevision = host.currentRunRevision(sessionId);
    const ownsRow = host.activePromptAdmissions.get(sessionId) === admission;
    if (ownsRow) {
      host.activePromptAdmissions.delete(sessionId);
      host.activePromptSessions.delete(sessionId);
    }
    const stillRunning = await host.discoveredRunState(sessionId);
    if (
      ownsRow &&
      stillRunning !== undefined &&
      settlementGeneration === host.generation &&
      settlementRevision === host.currentRunRevision(sessionId)
    )
      host.updateSessionStatus(sessionId, stillRunning);
  } catch (caught) {
    let error: unknown = caught;
    if (host.activePromptAdmissions.get(sessionId) !== admission)
      return "prompt";
    if (promptPreflightNotExecutedError(error))
      return await settleNotExecuted(error.message);
    if (busyPromptError(error)) {
      host.activePromptSessions.delete(sessionId);
      return await steerSession(host,
        sessionId,
        { ...input, text: bare },
        { echo: false },
      );
    }
    if (isSessionUnreachable(error)) {
      host.markTerminalOnly(sessionId);
      error = new Error(SHARED_ROUTE_UNAVAILABLE_MESSAGE);
    }
    host.finalizeThought(sessionId);
    host.finalizeAssistantMessage(sessionId);
    void host.refreshContextUsage(sessionId, { force: true });
    if (cancelledOperationError(error)) {
      host.updateSessionStatus(sessionId, "idle", { announce: false });
      appendCancelledNotice(host, sessionId);
      return "prompt";
    }
    host.updateSessionStatus(sessionId, "idle", { announce: false });
    const notice: NoticeActivity = {
      id: `gjc-error-${host.nextLocalId++}`,
      kind: "notice",
      sessionId,
      title: "GJC run failed",
      content: error instanceof Error ? error.message : String(error),
      tone: "warning",
      createdAt: nowLabel(),
    };
    host.appendTranscript(notice);
    host.emitActivity(sessionId, "failed");
    throw error;
  } finally {
    if (host.activePromptAdmissions.get(sessionId) === admission) {
      host.activePromptAdmissions.delete(sessionId);
      host.activePromptSessions.delete(sessionId);
      queueMicrotask(() => {
        if (
          host.disposed ||
          admissionGeneration !== host.generation ||
          host.activePromptAdmissions.has(sessionId) ||
          host.activePromptSessions.has(sessionId) ||
          host.sessions.get(sessionId)?.status !== "running"
        )
          return;
        void host.republishRunState(sessionId);
      });
    }
  }
  return "prompt";
}

async function reconcileRequestQuery(
  host: ControlHost,
  sessionId: string,
  query: "turn.result" | "turn.steer_status",
  input: Record<string, unknown>,
  isTerminal: (record: Record<string, unknown>) => boolean,
  isCurrent?: () => boolean,
): Promise<Record<string, unknown> | undefined> {
  const generation = host.generation;
  const cancellationWatermark = host.cancellationWatermarks.get(sessionId);
  const deadline = Date.now() + REQUEST_OUTCOME_RECONCILIATION_BUDGET_MS;
  const wasCancelledOrReplaced = () =>
    host.disposed ||
    generation !== host.generation ||
    host.locallyAbortedSessions.has(sessionId) ||
    host.cancellationWatermarks.get(sessionId) !== cancellationWatermark ||
    isCurrent?.() === false;

  while (!wasCancelledOrReplaced()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    let record: Record<string, unknown> | undefined;
    let queryFailed = false;
    try {
      const cli = await host.requireCli();
      if (wasCancelledOrReplaced()) return undefined;
      const queryTimeout = Math.min(
        REQUEST_OUTCOME_QUERY_TIMEOUT_MS,
        deadline - Date.now(),
      );
      if (queryTimeout <= 0) return undefined;
      const envelope = await cli.rawQuery(sessionId, query, input, {
        repo: host.repoFor(sessionId),
        timeoutMs: queryTimeout,
      });
      record = envelopeResult(envelope);
    } catch {
      if (wasCancelledOrReplaced()) return undefined;
      queryFailed = true;
    }
    if (wasCancelledOrReplaced()) return undefined;
    if (queryFailed) {
      const waitMs = Math.min(
        REQUEST_OUTCOME_RECONCILIATION_INTERVAL_MS,
        deadline - Date.now(),
      );
      if (waitMs <= 0) return undefined;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    if (!record) return { status: "unknown" };
    const normalized = {
      ...record,
      status: typeof record.status === "string" ? record.status : "unknown",
    };
    if (normalized.status === "unknown" || isTerminal(normalized))
      return normalized;
    const waitMs = Math.min(
      REQUEST_OUTCOME_RECONCILIATION_INTERVAL_MS,
      deadline - Date.now(),
    );
    if (waitMs <= 0) return undefined;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return undefined;
}

export async function awaitPromptSettlement(
  host: ControlHost,
  sessionId: string,
  operationRef: string,
  isCurrent?: () => boolean,
  kind: PromptSettlementKind = "prompt",
): Promise<
  | "terminal"
  | "unknown"
  | { kind: "not_executed"; detail: string }
> {
  const record = await reconcileRequestQuery(host,
    sessionId,
    "turn.result",
    { kind, clientRef: operationRef },
    (result) =>
      result.status === "terminal_ok" ||
      result.status === "failed" ||
      result.status === "unknown",
    isCurrent,
  );
  if (!record || record.status === "unknown") return "unknown";
  if (record.status === "failed") {
    if (record.startedAt === undefined)
      return {
        kind: "not_executed",
        detail: requestFailureDetail(record, PROMPT_NOT_EXECUTED_MESSAGE),
      };
    if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt))
      return "unknown";
    const error =
      record.error && typeof record.error === "object"
        ? (record.error as Record<string, unknown>)
        : undefined;
    if (error?.code === "aborted" || error?.code === "cancelled")
      return "terminal";
    throw new Error(requestFailureDetail(record, "GJC run failed."));
  }
  return record.status === "terminal_ok" ? "terminal" : "unknown";
}

export async function cancelRun(host: ControlHost, sessionId: string): Promise<void> {
  const previous = host.cancellationPromises.get(sessionId);
  if (previous) return previous;
  let resolveCancellation!: () => void;
  let rejectCancellation!: (error: unknown) => void;
  const completion = new Promise<void>((resolve, reject) => {
    resolveCancellation = resolve;
    rejectCancellation = reject;
  });
  void completion.catch(() => undefined);
  host.cancellationPromises.set(sessionId, completion);
  host.cancellingSessions.add(sessionId);
  try {
    const stop = await host.fireAbort(sessionId);
    if (stop === "no_active_turn" || stop === "answer_lost") {
      if (!(await hostSettledIdle(host, sessionId, stop)))
        throw new Error(unconfirmedStopMessage(stop));
    }
    host.finalizeThought(sessionId);
    host.finalizeAssistantMessage(sessionId);
    host.finalizeAllMessages(sessionId);
    host.toolSnapshots.delete(sessionId);
    cancelOpenTools(host, sessionId);
    host.settleOpenQuestions(sessionId, "cancelled");
    host.cancelPermissionsForSession(sessionId);
    if (stop !== "no_active_turn")
      appendCancelledNotice(host, sessionId, stop === "plain");
    host.locallyAbortedSessions.add(sessionId);
    host.cancellationWatermarks.set(sessionId, Date.now());
    host.activePromptAdmissions.delete(sessionId);
    host.activePromptSessions.delete(sessionId);
    clearRunState(host, sessionId);
    host.updateSessionStatus(sessionId, "idle");
    resolveCancellation();
  } catch (error) {
    rejectCancellation(error);
    throw error;
  } finally {
    host.cancellingSessions.delete(sessionId);
    if (host.cancellationPromises.get(sessionId) === completion)
      host.cancellationPromises.delete(sessionId);
  }
  return completion;
}

function clearRunState(host: ControlHost, sessionId: string): void {
  host.liveRunningSessions.delete(sessionId);
  host.liveRunningDigests.delete(sessionId);
  host.liveEvidenceAt.delete(sessionId);
  host.transcriptRunningSessions.delete(sessionId);
  host.workingPhaseSessions.delete(sessionId);
  host.runtimeIdleSessions.delete(sessionId);
  host.pendingAsyncWorkSessions.delete(sessionId);
  host.discoveredRunStates.delete(sessionId);
  host.compactingSessions.delete(sessionId);
  host.compactionRecordBaseline.delete(sessionId);
  host.compactionStartedAt.delete(sessionId);
}

export type StopOutcome = "owned" | "plain" | "no_active_turn" | "answer_lost";

const UNCONFIRMED_STOP_REASON = {
  no_active_turn:
    "이 창이 쓰는 연결에서는 중지할 작업을 찾지 못했고, 세션은 아직 작업 중으로 보입니다. 다른 곳에서 진행 중인 작업의 중지 여부는 확인되지 않았습니다.",
  answer_lost:
    "중지 요청은 보냈지만 응답이 오지 않았고, 세션은 아직 작업 중으로 보입니다. 잠시 뒤 다시 시도해 주세요.",
} as const;

function unconfirmedStopMessage(stop: keyof typeof UNCONFIRMED_STOP_REASON): string {
  return `GJC가 작업 중지를 확정하지 못했습니다. ${UNCONFIRMED_STOP_REASON[stop]}`;
}

const UNEXPECTED_STOP_ANSWER_MESSAGE =
  "GJC가 작업 중지를 확정하지 못했습니다. 예상하지 못한 응답을 받았습니다.";

const HOST_IDLE_POLLS = 4;
const HOST_IDLE_POLL_MS = 500;

async function hostSettledIdle(
  host: ControlHost,
  sessionId: string,
  stop: keyof typeof UNCONFIRMED_STOP_REASON,
): Promise<boolean> {
  if (stop === "no_active_turn" && host.activePromptSessions.has(sessionId))
    return false;
  for (let poll = 0; poll < HOST_IDLE_POLLS; poll += 1) {
    if (poll > 0)
      await new Promise((resolve) => setTimeout(resolve, HOST_IDLE_POLL_MS));
    try {
      const cli = await host.requireCli();
      const row = await cli.inspectSession(sessionId, {
        repo: host.repoFor(sessionId),
      });
      if (row?.activityState === "idle") return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function fireAbort(
  host: ControlHost,
  sessionId: string,
): Promise<StopOutcome> {
  try {
    const owned = await abortOwnedThroughControl(host, sessionId);
    return owned === "stopped" ? "owned" : owned;
  } catch (error) {
    if (!(error instanceof OwnedStopUnavailableError)) throw error;
  }
  const disposition = await abortPlainThroughControl(host, sessionId);
  return disposition === "stopped" ? "plain" : "no_active_turn";
}

async function abortPlainThroughControl(
  host: ControlHost,
  sessionId: string,
): Promise<"stopped" | "no_active_turn"> {
  const cli = await host.requireCli();
  const answer = await cli
    .rawControl(sessionId, "turn.abort", {}, { repo: host.repoFor(sessionId) })
    .catch((error: unknown): never => {
      throw new OwnedStopUnavailableError(error);
    });
  if (answer?.turn === "stopped" || answer?.aborted === true) return "stopped";
  if (answer?.turn === "no_active_turn") return "no_active_turn";
  throw new Error(UNEXPECTED_STOP_ANSWER_MESSAGE);
}

export function appendCancelledNotice(
  host: ControlHost,
  sessionId: string,
  ownedWorkUnconfirmed = false,
): void {
  const content = ownedWorkUnconfirmed
    ? "진행 중인 작업이 취소되어 종료됐습니다. 다만 이 호스트의 백그라운드 작업은 중지 여부가 확인되지 않았습니다."
    : "진행 중인 작업이 취소되어 종료됐습니다.";
  const items = host.transcripts.get(sessionId) ?? [];
  if (
    items.some(
      (item) =>
        item.kind === "notice" &&
        item.title === "작업 취소됨" &&
        item.content === content,
    )
  )
    return;
  host.appendTranscript({
    id: `gjc-cancelled-${host.nextLocalId++}`,
    kind: "notice",
    sessionId,
    title: "작업 취소됨",
    content,
    tone: "neutral",
    createdAt: nowLabel(),
  });
}

async function abortOwnedThroughControl(
  host: ControlHost,
  sessionId: string,
): Promise<"stopped" | "no_active_turn" | "answer_lost"> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const idempotencyKey = `gajae-abort-${randomUUID()}`;
    let result: Record<string, unknown> | undefined;
    try {
      result = await host.controlSession(
        sessionId,
        "turn.abort",
        {
          mode: "terminal",
          scope: "owned",
          operator: true,
        },
        { idempotencyKey, confirm: true },
      );
    } catch (error) {
      if (uncertainAfterSendError(error)) return "answer_lost";
      throw error;
    }
    if (result?.turn === "stopped") return "stopped";
    if (result?.turn === "uncertain") return "answer_lost";
    if (result?.turn !== "no_active_turn") break;
    if (attempt === 4) return "no_active_turn";
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(UNEXPECTED_STOP_ANSWER_MESSAGE);
}

export function cancelOpenTools(host: ControlHost, sessionId: string): void {
  const items = host.transcripts.get(sessionId) ?? [];
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (!LIVE_TOOL_STATUSES.has(item.status)) continue;
    item.status = "cancelled";
    if (item.subagents) {
      item.subagents = item.subagents.map((agent) =>
        agent.status === "running" || agent.status === "waiting"
          ? { ...agent, status: "failed" }
          : agent,
      );
    }
    host.emitEvent({ type: "tool.updated", tool: { ...item } });
  }
}

export async function querySessionItems(
  host: ControlHost,
  sessionId: string,
  query: string,
  input: Record<string, unknown> = {},
  options?: { strict?: boolean },
): Promise<unknown[]> {
  try {
    const cli = await host.requireCli();
    return await cli.queryItems(sessionId, query, input, {
      repo: host.repoFor(sessionId),
    });
  } catch (error) {
    if (!options?.strict) return [];
    throw error;
  }
}
