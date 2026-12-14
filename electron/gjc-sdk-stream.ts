import type { AgentCommand, AgentConfigOption, AgentConfigOptionValue, AgentEvent, AgentSession, ChatMessage, PlanActivity, SessionRetry, ThoughtActivity, ToolActivity, TranscriptItem } from "../shared/agent-contract.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import { GjcSdkCli, SdkCliError } from "./gjc-sdk-cli.js";
import {
  agentCommands,
  artifactReferences,
  awaitingApproval,
  inferToolName,
  LIVE_TOOL_STATUSES,
  markUpdated,
  nowLabel,
  PendingPermission,
  PermissionResponse,
  readableSessionTitle,
  receiptSubagentStatus,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
  TAIL_WINDOW_MS,
  tailReadPause,
  tailRetryPause,
  taskStatus,
  taskSubagents,
  textFromContent,
  toolDiffText,
  toolImageRefs,
  toolResultText,
  toolStatus,
} from "./gjc-sdk-foundation.js";
import { fullToolText } from "./gjc-sdk-commands.js";

export function lastTailTranscriptId(
  items: ReadonlyArray<{ kind: string; payload: unknown }>,
): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "transcript") continue;
    const id = (item.payload as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

export interface StreamHost {
  readonly disposed: boolean;
  readonly tailReads: Map<string, Promise<void>>;
  readonly attachedSessions: Set<string>;
  readonly tailControllers: Map<string, AbortController>;
  clearTodoPoll(sessionId: string): void;
  readonly toolObservers: Map<string, AbortController>;
  readonly toolSnapshots: Map<string, Map<string, ToolActivity>>;
  readonly tailCheckpoints: Map<string, { cursor: string; afterTranscriptId: string }>;
  readonly tailEventPositions: Map<string, { generation: number; seq: number }>;
  refreshWorkflowQuestions(sessionId: string): Promise<void>;
  followAskGate(sessionId: string, toolCallId: string): Promise<void>;
  requireCli(): Promise<GjcSdkCli>;
  projectToolStream(sessionId: string, kind: string, payload: Record<string, unknown>): void;
  repoFor(sessionId: string): string;
  projectMessageChunk(
    sessionId: string,
    role: ChatMessage["role"],
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "user_message_chunk" | "agent_message_chunk" }
    >,
  ): void;
  finalizeAssistantMessage(sessionId: string): void;
  refreshTranscriptFromFile(sessionId: string): Promise<void>;
  readonly transcripts: Map<string, TranscriptItem[]>;
  noteTranscriptEpoch(sessionId: string): void;
  readonly emitEvent: (event: AgentEvent) => void;
  appendTranscript(item: TranscriptItem): void;
  projectWorkflowGate(
    sessionId: string,
    payload: Record<string, unknown>,
  ): void;
  requestProgressRefresh(sessionId: string): void;
  upsertTool(
    sessionId: string,
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "tool_call" | "tool_call_update" }
    >,
  ): void;
  settleOpenQuestions(
    sessionId: string,
    status: "cancelled" | "timeout",
  ): void;
  handleSessionUpdate(notification: SessionNotification): void;
  updateSessionStatus(
    sessionId: string,
    status: AgentSession["status"],
    options?: { announce?: boolean },
  ): void;
  readonly generation: number;
  currentRunRevision(sessionId: string): number;
  discoveredRunState(
    sessionId: string,
  ): Promise<AgentSession["status"] | undefined>;
  refreshSdkCommands(
    sessionId: string,
    advertised?: AgentCommand[],
  ): Promise<void>;
  captureSessionState(
    sessionId: string,
    options: SessionConfigOption[],
    mode?: string | null,
  ): void;
  readonly sessionConfig: Map<string, AgentConfigOption[]>;
  readonly modelProfiles: Map<string, AgentConfigOptionValue[]>;
  refreshSessionConfigOptions(sessionId: string): Promise<void>;
  refreshModelCapabilities(sessionId: string): Promise<void>;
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
  readonly contextUsageObservedAt: Map<string, number>;
  readonly activeThoughts: Map<string, string>;
  nextLocalId: number;
  readonly sessionPlans: Map<string, PlanActivity>;
  markTranscriptRowDirty(sessionId: string, rowId: string): void;
  readonly toolRowIndices: Map<string, Map<string, number>>;
  readonly locallyAbortedSessions: Set<string>;
  persistArtifact(
    sessionId: string,
    artifactId: string,
    value: unknown,
  ): Promise<void>;
  readTodoRecords(
    sessionId: string,
  ): Promise<unknown[] | undefined>;
  resolveToolImages(items: TranscriptItem[]): Promise<void>;
  emitActivity(
    sessionId: string,
    category: Extract<AgentEvent, { type: "session.activity" }>["category"],
  ): void;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly sessions: Map<string, AgentSession>;
  readonly sessionMetadata: SessionMetadataStore | undefined;
  readonly compactionRecordWatermark: Map<string, number>;
  readonly compactingSessions: Set<string>;
  readonly compactionStartedAt: Map<string, number>;
  readonly compactionRecordBaseline: Map<string, number>;
  readonly cancellationWatermarks: Map<string, number>;
  recordLiveEvidence(sessionId: string): void;
  advanceRunRevision(sessionId: string): number;
  readonly workingPhaseSessions: Set<string>;
  readonly runtimeIdleSessions: Set<string>;
  readPersistedTranscript(
    sessionId: string,
  ): Promise<TranscriptItem[] | undefined>;
  readonly liveRunningSessions: Set<string>;
  rememberLiveRunningTranscriptSize(
    sessionId: string,
  ): Promise<void>;
  readonly activePromptSessions: Set<string>;
  readonly transcriptRunningSessions: Set<string>;
  readonly pendingAsyncWorkSessions: Map<string, string[]>;
  clearRunningLatches(sessionId: string): void;
  readonly cancellingSessions: Set<string>;
}

export function startTailFollower(host: StreamHost, sessionId: string): void {
  if (
    host.disposed ||
    host.tailReads.has(sessionId) ||
    !host.attachedSessions.has(sessionId)
  )
    return;
  const abortController = new AbortController();
  host.tailControllers.set(sessionId, abortController);
  const follow = followSessionTail(host, sessionId, abortController).finally(
    () => {
      if (host.tailReads.get(sessionId) === follow)
        host.tailReads.delete(sessionId);
      if (host.tailControllers.get(sessionId) === abortController)
        host.tailControllers.delete(sessionId);
    },
  );
  host.tailReads.set(sessionId, follow);
  void follow.catch(() => undefined);
  host.clearTodoPoll(sessionId);
  startToolObserver(host, sessionId);
}

export function stopTailFollower(host: StreamHost, sessionId: string): void {
  host.toolObservers.get(sessionId)?.abort();
  host.toolObservers.delete(sessionId);
  host.toolSnapshots.delete(sessionId);
  host.tailControllers.get(sessionId)?.abort();
  host.tailControllers.delete(sessionId);
  host.tailReads.delete(sessionId);
  host.tailCheckpoints.delete(sessionId);
  host.tailEventPositions.delete(sessionId);
}

export function startToolObserver(host: StreamHost, sessionId: string): void {
  if (host.toolObservers.has(sessionId) || host.disposed) return;
  const controller = new AbortController();
  host.toolObservers.set(sessionId, controller);
  void host.refreshWorkflowQuestions(sessionId);
  const questionTimer = setInterval(() => {
    if (host.disposed || controller.signal.aborted) return;
    const pending = (host.transcripts.get(sessionId) ?? []).some((item) =>
      (item.kind === "tool" && item.name.toLowerCase() === "ask" && LIVE_TOOL_STATUSES.has(item.status)) ||
      (item.kind === "question" && item.answerable),
    );
    if (pending) void host.refreshWorkflowQuestions(sessionId);
  }, 2_000);
  const detached = new Promise<void>((resolve) => {
    controller.signal.addEventListener("abort", () => {
      clearInterval(questionTimer);
      resolve();
    }, { once: true });
  });
  void (async () => {
    while (!host.disposed && !controller.signal.aborted && host.attachedSessions.has(sessionId)) {
      try {
        const cli = await host.requireCli();
        if (controller.signal.aborted) return;
        await cli.observeTools(sessionId, (kind, payload) => {
          if (!controller.signal.aborted && !host.disposed)
            host.projectToolStream(sessionId, kind, payload);
        }, controller.signal, host.repoFor(sessionId));
      } catch {
      }
      if (!controller.signal.aborted) await tailReadPause(detached);
    }
  })().finally(() => {
    clearInterval(questionTimer);
    if (host.toolObservers.get(sessionId) === controller) host.toolObservers.delete(sessionId);
  });
}

export function projectToolStream(host: StreamHost, sessionId: string, kind: string, payload: Record<string, unknown>): void {
  if (kind === "message_update" || kind === "message_end") {
    const event = payload.event as Record<string, unknown> | undefined;
    const message = event?.message as Record<string, unknown> | undefined;
    if (event?.type !== kind || message?.role !== "assistant" || !Array.isArray(message.content)) return;
    const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
    if (kind === "message_update") {
      if (delta?.type === "thinking_delta" && typeof delta.delta === "string")
        projectThoughtChunk(host, sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: delta.delta } });
      if (delta?.type === "text_delta" && typeof delta.delta === "string") {
        finalizeThought(host, sessionId);
        host.projectMessageChunk(sessionId, "assistant", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta.delta } });
      }
    } else {
      finalizeThought(host, sessionId);
      host.finalizeAssistantMessage(sessionId);
      void host.refreshTranscriptFromFile(sessionId);
    }
    return;
  }
  if (kind === "turn_stream") {
    if (payload.sessionId !== sessionId || typeof payload.text !== "string" ||
      typeof payload.messageRef !== "string" ||
      (payload.phase !== "live" && payload.phase !== "finalized")) return;
    const recorded = [...(host.transcripts.get(sessionId) ?? [])].reverse().find((item) =>
      item.kind === "message" && item.role === "assistant" &&
      item.content === payload.text &&
      (item.id.startsWith("shared-message-") || item.id.startsWith("gjc-message-")),
    );
    const id = recorded?.id ?? `gjc-message-stream-${payload.messageRef}`;
    const existing = host.transcripts.get(sessionId)?.find((item) => item.id === id);
    if (existing?.kind === "message" && existing.streaming === false && payload.phase === "live") return;
    const message: ChatMessage = {
      id, kind: "message", sessionId, role: "assistant", content: payload.text,
      createdAt: existing?.createdAt ?? nowLabel(), streaming: payload.phase === "live",
    };
    if (existing?.kind === "message") {
      Object.assign(existing, message);
      host.noteTranscriptEpoch(sessionId);
      host.emitEvent({ type: "message.updated", message: { ...message } });
    } else host.appendTranscript(message);
    return;
  }
  if (kind === "workflow_gate") {
    host.projectWorkflowGate(sessionId, payload);
    host.requestProgressRefresh(sessionId);
    return;
  }
  const event = payload.event;
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  const value = event as Record<string, unknown>;
  if (value.type !== kind || typeof value.toolCallId !== "string" || typeof value.toolName !== "string") return;
  if (!["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(kind)) return;
  const existing = host.transcripts.get(sessionId)?.find((item) => item.kind === "tool" && item.id === value.toolCallId);
  if (existing?.kind === "tool" && !LIVE_TOOL_STATUSES.has(existing.status)) return;
  const ended = kind === "tool_execution_end";
  if (ended) host.requestProgressRefresh(sessionId);
  const result = ended ? value.result : value.partialResult;
  const record = result && typeof result === "object" && !Array.isArray(result)
    ? result as Record<string, unknown> : undefined;
  const text = record ? toolResultText(record) ?? "" : undefined;
  host.upsertTool(sessionId, {
    sessionUpdate: kind === "tool_execution_start" ? "tool_call" : "tool_call_update",
    toolCallId: value.toolCallId,
    title: value.toolName,
    rawInput: value.args,
    status: ended ? value.isError === true ? "failed" : "completed" : "in_progress",
    ...(record ? {
      rawOutput: !ended && value.toolName === "bash"
        ? `[실시간 출력 스냅샷 · 앞부분이 생략될 수 있음]\n${text}` : text,
      content: Array.isArray(record.content) ? record.content : undefined,
    } : {}),
  });
  const tool = host.transcripts.get(sessionId)?.find((item): item is ToolActivity => item.kind === "tool" && item.id === value.toolCallId);
  if (!tool) return;
  let snapshots = host.toolSnapshots.get(sessionId);
  if (!snapshots) host.toolSnapshots.set(sessionId, snapshots = new Map());
  snapshots.set(tool.id, { ...tool });
  if (snapshots.size > 256) snapshots.delete(snapshots.keys().next().value!);
  if (kind === "tool_execution_start" && value.toolName === "ask")
    void host.followAskGate(sessionId, value.toolCallId);
  if (ended && value.toolName === "ask") void host.refreshWorkflowQuestions(sessionId);
  if (
    ended &&
    value.isError === true &&
    value.toolName === "ask" &&
    (text ?? "").includes("gjc.ask.timeout")
  )
    host.settleOpenQuestions(sessionId, "timeout");
}

async function followSessionTail(
  host: StreamHost,
  sessionId: string,
  controller: AbortController,
): Promise<void> {
  const detached = new Promise<void>((resolve) => {
    if (controller.signal.aborted) resolve();
    else
      controller.signal.addEventListener("abort", () => resolve(), {
        once: true,
      });
  });
  let transientFailures = 0;
  while (
    !host.disposed &&
    !controller.signal.aborted &&
    host.attachedSessions.has(sessionId)
  ) {
    try {
      const cli = await host.requireCli();
      const tail = await cli.tail(sessionId, {
        repo: host.repoFor(sessionId),
        ...host.tailCheckpoints.get(sessionId),
        untilIdle: true,
        timeoutMs: TAIL_WINDOW_MS,
        signal: controller.signal,
      });
      transientFailures = 0;
      if (tail.gap) {
        host.tailCheckpoints.delete(sessionId);
        await host.refreshTranscriptFromFile(sessionId);
        await tailReadPause(detached);
        continue;
      }
      const afterTranscriptId =
        lastTailTranscriptId(tail.items) ??
        host.tailCheckpoints.get(sessionId)?.afterTranscriptId;
      if (tail.checkpointToken && afterTranscriptId)
        host.tailCheckpoints.set(sessionId, {
          cursor: tail.checkpointToken,
          afterTranscriptId,
        });
      else host.tailCheckpoints.delete(sessionId);
      projectTailItems(host, sessionId, tail.items);
      if (tail.source === "offline") return;
      await tailReadPause(detached);
    } catch (error) {
      if (controller.signal.aborted || host.disposed) return;
      if (error instanceof SdkCliError) {
        if (error.code === "aborted") return;
        if (error.code === "tail_timeout") {
          await tailReadPause(detached);
          continue;
        }
        if (
          error.code === "retention_gap" ||
          (error.code === "usage" && host.tailCheckpoints.has(sessionId))
        ) {
          host.tailCheckpoints.delete(sessionId);
          await host.refreshTranscriptFromFile(sessionId);
          await tailReadPause(detached);
          continue;
        }
        if (
          error.code === "session_deleted" ||
          error.code === "session_unavailable"
        )
          return;
      }
      transientFailures += 1;
      await tailRetryPause(detached, transientFailures);
      continue;
    }
  }
}

export function projectTailItems(
  host: StreamHost,
  sessionId: string,
  items: Array<{
    kind: string;
    payload: unknown;
    generation?: number;
    seq?: number;
  }>,
): void {
  let transcriptEvidence = false;
  const priorPosition = host.tailEventPositions.get(sessionId);
  let newestPosition = priorPosition;
  for (const item of items) {
    const payload =
      item.payload &&
      typeof item.payload === "object" &&
      !Array.isArray(item.payload)
        ? (item.payload as Record<string, unknown>)
        : undefined;
    const directUpdate = payload?.sessionUpdate;
    const nested =
      payload?.update &&
      typeof payload.update === "object" &&
      !Array.isArray(payload.update)
        ? (payload.update as Record<string, unknown>)
        : undefined;
    const positioned =
      typeof item.generation === "number" && typeof item.seq === "number";
    const isNewTailEvent =
      positioned &&
      priorPosition !== undefined &&
      (item.generation! > priorPosition.generation ||
        (item.generation === priorPosition.generation &&
          item.seq! > priorPosition.seq));
    const projectUpdate = (source: Record<string, unknown>) => {
      if (typeof source.sessionUpdate !== "string") return;
      let update = source;
      if (!isNewTailEvent) {
        const meta = source._meta;
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          const otherMeta = { ...(meta as Record<string, unknown>) };
          delete otherMeta.gjcRunning;
          delete otherMeta.gjcPhase;
          delete otherMeta.gjcCompactionState;
          delete otherMeta.gjcRetryState;
          update = { ...source, _meta: otherMeta };
        }
      }
      host.handleSessionUpdate({
        sessionId,
        update: update as unknown as SessionUpdate,
      });
    };
    if (typeof directUpdate === "string") projectUpdate(payload!);
    else if (typeof nested?.sessionUpdate === "string") projectUpdate(nested);
    if (item.kind === "transcript") transcriptEvidence = true;
    if (
      positioned &&
      (!newestPosition || item.generation! > newestPosition.generation ||
        (item.generation === newestPosition.generation &&
          item.seq! > newestPosition.seq))
    )
      newestPosition = { generation: item.generation!, seq: item.seq! };
    if (
      (item.kind === "turn_start" || item.kind === "agent_start") &&
      isNewTailEvent
    )
      host.updateSessionStatus(sessionId, "running");
    if (item.kind === "agent_failed" && isNewTailEvent)
      host.updateSessionStatus(sessionId, "failed", { announce: false });
    if (
      isNewTailEvent &&
      (item.kind === "turn_end" || item.kind === "agent_end")
    ) {
      void reconcileTailTerminalState(host, sessionId);
      host.requestProgressRefresh(sessionId);
    }
    if (item.kind === "session_closed" || item.kind === "session_terminated")
      stopTailFollower(host, sessionId);
  }
  if (newestPosition) host.tailEventPositions.set(sessionId, newestPosition);
  if (transcriptEvidence) void host.refreshTranscriptFromFile(sessionId);
}

export async function reconcileTailTerminalState(host: StreamHost, sessionId: string): Promise<void> {
  const generation = host.generation;
  const revision = host.currentRunRevision(sessionId);
  const state = await host.discoveredRunState(sessionId);
  if (state !== undefined && state !== "running" && generation === host.generation && revision === host.currentRunRevision(sessionId))
    host.updateSessionStatus(sessionId, state);
}

export function handleSessionUpdate(host: StreamHost, notification: SessionNotification): void {
  const { sessionId, update } = notification;
  switch (update.sessionUpdate) {
    case "user_message_chunk":
      host.projectMessageChunk(sessionId, "user", update);
      break;
    case "agent_message_chunk":
      finalizeThought(host, sessionId);
      host.projectMessageChunk(sessionId, "assistant", update);
      break;
    case "agent_thought_chunk":
      projectThoughtChunk(host, sessionId, update);
      break;
    case "tool_call":
      finalizeThought(host, sessionId);
      host.upsertTool(sessionId, update);
      break;
    case "tool_call_update":
      host.upsertTool(sessionId, update);
      break;
    case "session_info_update":
      patchSessionInfo(host, sessionId, update);
      break;
    case "plan":
      upsertPlan(host, sessionId, update.entries);
      break;
    case "available_commands_update": {
      void host.refreshSdkCommands(
        sessionId,
        agentCommands(update.availableCommands),
      );
      break;
    }
    case "config_option_update": {
      host.captureSessionState(sessionId, update.configOptions);
      if (host.attachedSessions.has(sessionId)) {
        const selected = host.sessionConfig
          .get(sessionId)
          ?.find(
            (option) => option.category === "model" || option.id === "model",
          )?.currentValue;
        const known =
          typeof selected === "string" &&
          (host.modelProfiles.get(sessionId) ?? []).some(
            (profile) => profile.value === selected,
          );
        if (typeof selected === "string" && !known)
          void host.refreshSessionConfigOptions(sessionId);
        else void host.refreshModelCapabilities(sessionId);
      }
      break;
    }
    case "current_mode_update":
      host.patchSessionRuntime(sessionId, { mode: update.currentModeId });
      break;
    case "usage_update":
      host.contextUsageObservedAt.set(sessionId, Date.now());
      if (update.size > 0)
        host.patchSessionRuntime(sessionId, {
          usagePercent: Math.min(
            100,
            Math.max(0, (update.used / update.size) * 100),
          ),
          usagePending: false,
        });
      break;
    default:
      break;
  }
}

export function projectThoughtChunk(
  host: StreamHost,
  sessionId: string,
  update: Extract<SessionUpdate, { sessionUpdate: "agent_thought_chunk" }>,
): void {
  const text = textFromContent(update.content);
  if (!text) return;
  const existingId = host.activeThoughts.get(sessionId);
  if (existingId) {
    const thought = (host.transcripts.get(sessionId) ?? []).find(
      (item): item is ThoughtActivity =>
        item.kind === "thought" && item.id === existingId,
    );
    if (!thought) return;
    thought.content += text;
    host.noteTranscriptEpoch(sessionId);
    host.emitEvent({
      type: "thought.delta",
      sessionId,
      thoughtId: thought.id,
      delta: text,
      streaming: true,
    });
    return;
  }
  const thought: ThoughtActivity = {
    id: update.messageId
      ? `gjc-thought-${update.messageId}`
      : `gjc-thought-${host.nextLocalId++}`,
    kind: "thought",
    sessionId,
    content: text,
    createdAt: nowLabel(),
    streaming: true,
  };
  host.activeThoughts.set(sessionId, thought.id);
  host.appendTranscript(thought);
}

export function finalizeThought(host: StreamHost, sessionId: string): void {
  const thoughtId = host.activeThoughts.get(sessionId);
  if (!thoughtId) return;
  const thought = (host.transcripts.get(sessionId) ?? []).find(
    (item): item is ThoughtActivity =>
      item.kind === "thought" && item.id === thoughtId,
  );
  if (thought) {
    thought.streaming = false;
    host.noteTranscriptEpoch(sessionId);
    host.emitEvent({
      type: "thought.delta",
      sessionId,
      thoughtId,
      delta: "",
      streaming: false,
    });
  }
  host.activeThoughts.delete(sessionId);
}

function upsertPlan(
  host: StreamHost,
  sessionId: string,
  entries: Extract<SessionUpdate, { sessionUpdate: "plan" }>["entries"],
): void {
  const items = host.transcripts.get(sessionId) ?? [];
  const existing = items.find(
    (item): item is PlanActivity => item.kind === "plan",
  );
  const plan: PlanActivity = {
    id: existing?.id ?? `gjc-plan-${host.nextLocalId++}`,
    kind: "plan",
    sessionId,
    entries: entries.map((entry) => ({
      content: entry.content,
      status:
        entry.status === "in_progress" || entry.status === "completed"
          ? entry.status
          : "pending",
    })),
    createdAt: existing?.createdAt ?? nowLabel(),
  };
  if (existing) {
    Object.assign(existing, plan);
    host.noteTranscriptEpoch(sessionId);
  } else host.appendTranscript(plan);
  host.sessionPlans.set(sessionId, existing ?? plan);
  host.markTranscriptRowDirty(sessionId, plan.id);
  host.emitEvent({
    type: "plan.updated",
    plan: { ...plan, entries: plan.entries.map((entry) => ({ ...entry })) },
  });
}

export function upsertTool(
  host: StreamHost,
  sessionId: string,
  update: Extract<
    SessionUpdate,
    { sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): void {
  host.markTranscriptRowDirty(sessionId, update.toolCallId);
  const items = host.transcripts.get(sessionId) ?? [];
  let indices = host.toolRowIndices.get(sessionId);
  if (!indices) {
    indices = new Map();
    host.toolRowIndices.set(sessionId, indices);
  }
  let existingIndex = indices.get(update.toolCallId);
  const indexed =
    existingIndex === undefined ? undefined : items[existingIndex];
  let existing: ToolActivity | undefined =
    indexed?.kind === "tool" && indexed.id === update.toolCallId
      ? indexed
      : undefined;
  if (!existing) {
    existingIndex = items.findIndex(
      (item): item is ToolActivity =>
        item.kind === "tool" && item.id === update.toolCallId,
    );
    const found = existingIndex >= 0 ? items[existingIndex] : undefined;
    existing = found?.kind === "tool" ? found : undefined;
    if (existingIndex >= 0) indices.set(update.toolCallId, existingIndex);
    else indices.delete(update.toolCallId);
  }
  if (
    host.locallyAbortedSessions.has(sessionId) &&
    update.sessionUpdate === "tool_call" &&
    !existing
  )
    return;
  if (update.sessionUpdate === "tool_call" && !existing)
    host.finalizeAssistantMessage(sessionId);
  const name = inferToolName(update, existing);
  const input =
    update.rawInput &&
    typeof update.rawInput === "object" &&
    !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : undefined;
  const diff =
    toolDiffText(update.rawOutput, update.content) ?? existing?.diff;
  const images = [
    ...toolImageRefs(update.content),
    ...toolImageRefs(update.rawOutput),
  ];
  const projectedStatus = update.status
    ? toolStatus(update.status)
    : (existing?.status ?? "running");
  const rawOutput = update.rawOutput ?? update.content;
  const outputText = fullToolText(rawOutput);
  const subagents =
    name === "task"
      ? input
        ? taskSubagents(input, projectedStatus, outputText)
        : existing?.subagents?.map((agent) => ({
            ...agent,
            status:
              receiptSubagentStatus(outputText, agent.id) ??
              taskStatus(projectedStatus),
          }))
      : undefined;
  const patch: ToolActivity = {
    id: update.toolCallId,
    kind: "tool",
    sessionId,
    name,
    description: update.title ?? existing?.description ?? name,
    command: fullToolText(update.rawInput) ?? existing?.command,
    status: projectedStatus,
    createdAt: existing?.createdAt ?? nowLabel(),
    output: fullToolText(update.rawOutput ?? update.content) ?? existing?.output,
    artifactRefs: [
      ...new Set([
        ...(existing?.artifactRefs ?? []),
        ...artifactReferences(update.rawInput),
        ...artifactReferences(update.rawOutput ?? update.content),
      ]),
    ],
    ...(diff ? { diff } : {}),
    ...(typeof input?.path === "string" && input.path
      ? { targetPath: input.path }
      : existing?.targetPath
        ? { targetPath: existing.targetPath }
        : {}),
    ...(images.length > 0
      ? { images }
      : existing?.images
        ? { images: existing.images }
        : {}),
    ...(subagents && subagents.length > 0 ? { subagents } : {}),
  };
  if (update.rawInput !== undefined) {
    const id = `${sessionId}-${update.toolCallId}-input`.replace(
      /[^A-Za-z0-9._-]/g,
      "_",
    );
    patch.inputArtifactId = id;
    void host.persistArtifact(sessionId, id, update.rawInput).catch((error) =>
      console.error(`Failed to persist tool input artifact ${id}`, error),
    );
  }
  if (update.rawOutput !== undefined || update.content !== undefined) {
    const id = `${sessionId}-${update.toolCallId}-output`.replace(
      /[^A-Za-z0-9._-]/g,
      "_",
    );
    patch.outputArtifactId = id;
    void host.persistArtifact(
      sessionId,
      id,
      update.rawOutput ?? update.content,
    ).catch((error) =>
      console.error(`Failed to persist tool output artifact ${id}`, error),
    );
  }
  if (existing) {
    Object.assign(existing, patch);
    host.noteTranscriptEpoch(sessionId);
    host.emitEvent({ type: "tool.updated", tool: { ...existing } });
  } else {
    host.appendTranscript(patch);
  }
  if (name === "todo_write" && patch.status === "completed")
    void host.readTodoRecords(sessionId);
  if (patch.images?.some((image) => image.blobId && !image.dataUrl)) {
    const settled = existing ?? patch;
    void host.resolveToolImages([settled])
      .then(() => {
        host.noteTranscriptEpoch(sessionId);
        host.emitEvent({ type: "tool.updated", tool: { ...settled } });
      })
      .catch(() => undefined);
  }
}

export function patchTool(host: StreamHost, toolId: string, patch: Partial<ToolActivity>): void {
  for (const items of host.transcripts.values()) {
    const tool = items.find(
      (item): item is ToolActivity =>
        item.kind === "tool" && item.id === toolId,
    );
    if (!tool) continue;
    const waiting =
      tool.status !== "approval-required" &&
      patch.status === "approval-required";
    Object.assign(tool, patch);
    host.noteTranscriptEpoch(tool.sessionId);
    host.emitEvent({ type: "tool.updated", tool: { ...tool } });
    if (waiting) host.emitActivity(tool.sessionId, "permission");
    return;
  }
}

export function requestPermission(
  host: StreamHost,
  request: PendingPermission["request"],
): Promise<PermissionResponse> {
  const { toolCall } = request;
  host.upsertTool(request.sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: toolCall.toolCallId,
    ...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
    status: "pending",
  });
  return new Promise((resolve) => {
    const pending = { request, resolve };
    host.pendingPermissions.set(toolCall.toolCallId, pending);
    patchTool(host, toolCall.toolCallId, awaitingApproval(pending));
  });
}

function retryFromMeta(
  meta: Record<string, unknown> | null | undefined,
): SessionRetry | undefined {
  if (meta?.gjcRetryState !== "waiting") return undefined;
  const attempt = meta.gjcRetryAttempt;
  const delayMs = meta.gjcRetryDelayMs;
  if (typeof attempt !== "number" || typeof delayMs !== "number") return undefined;
  const maxAttempts = meta.gjcRetryMaxAttempts;
  const error = meta.gjcRetryErrorMessage;
  return {
    attempt,
    ...(meta.gjcRetryUnbounded !== true && typeof maxAttempts === "number"
      ? { maxAttempts }
      : {}),
    retryAt: Date.now() + Math.max(0, delayMs),
    ...(typeof error === "string" && error.trim() ? { error: error.trim() } : {}),
  };
}

export function patchSessionInfo(
  host: StreamHost,
  sessionId: string,
  update: Extract<SessionUpdate, { sessionUpdate: "session_info_update" }>,
): void {
  const session = host.sessions.get(sessionId);
  if (!session) return;
  if (update.title?.trim() && !host.sessionMetadata?.getAlias(sessionId)) {
    session.title = readableSessionTitle(sessionId, update.title);
  }
  if (update.updatedAt) markUpdated(session, update.updatedAt);
  const phase =
    typeof update._meta?.gjcPhase === "string"
      ? update._meta.gjcPhase
      : undefined;
  const running = update._meta?.gjcRunning;
  const compactionState =
    update._meta?.gjcCompactionState === "start" ||
    update._meta?.gjcCompactionState === "end"
      ? update._meta.gjcCompactionState
      : undefined;
  const phaseTimestamp =
    typeof update.updatedAt === "string" ? Date.parse(update.updatedAt) : NaN;
  const staleOrderedPhase =
    (phase === "compacting" || phase === "working") &&
    Number.isFinite(phaseTimestamp) &&
    (host.compactionRecordWatermark.get(sessionId) ?? -Infinity) >=
      phaseTimestamp;
  if (phase === "compacting" && !staleOrderedPhase) {
    session.phase = "compacting";
    host.compactingSessions.add(sessionId);
    if (Number.isFinite(phaseTimestamp))
      host.compactionStartedAt.set(sessionId, phaseTimestamp);
    if (!host.locallyAbortedSessions.has(sessionId))
      session.status = "running";
  } else if (phase && !staleOrderedPhase) {
    if (
      (phase === "working" && update.updatedAt !== undefined) ||
      phase === "responding" ||
      phase === "idle"
    ) {
      host.compactingSessions.delete(sessionId);
      host.compactionRecordBaseline.delete(sessionId);
      host.compactionStartedAt.delete(sessionId);
    }
    session.phase =
      phase === "responding" || phase === "idle" ? undefined : phase;
  }
  const lifecycleChanged =
    update.updatedAt !== undefined || compactionState !== undefined;
  const runtimeConfirmedWorkingCycle =
    lifecycleChanged &&
    !staleOrderedPhase &&
    (running === true || (phase !== undefined && phase !== "idle"));
  if (runtimeConfirmedWorkingCycle) {
    const cancelledAt = host.cancellationWatermarks.get(sessionId);
    if (cancelledAt !== undefined && Number.isFinite(phaseTimestamp) && phaseTimestamp > cancelledAt) {
      host.locallyAbortedSessions.delete(sessionId);
      host.cancellationWatermarks.delete(sessionId);
    }
    host.recordLiveEvidence(sessionId);
    host.advanceRunRevision(sessionId);
    host.workingPhaseSessions.add(sessionId);
    host.runtimeIdleSessions.delete(sessionId);
  }
  const runtimeFinishedWorkingCycle =
    lifecycleChanged &&
    (phase === "idle" || (phase === undefined && running === false)) &&
    host.workingPhaseSessions.has(sessionId);
  if (runtimeFinishedWorkingCycle) {
    host.runtimeIdleSessions.add(sessionId);
    void host.readPersistedTranscript(sessionId);
  }
  if (
    running === true &&
    !staleOrderedPhase &&
    !host.locallyAbortedSessions.has(sessionId)
  ) {
    if (session.status !== "running" && !runtimeConfirmedWorkingCycle)
      host.advanceRunRevision(sessionId);
    host.recordLiveEvidence(sessionId);
    session.status = "running";
    if (!host.liveRunningSessions.has(sessionId)) {
      host.liveRunningSessions.add(sessionId);
      void host.rememberLiveRunningTranscriptSize(sessionId);
    }
  }
  if (phase === "compacting" && !staleOrderedPhase) {
    void host.readPersistedTranscript(sessionId).catch(() => undefined);
  }
  const neverConfirmedRunning = !host.liveRunningSessions.has(sessionId);
  const staleForActivePrompt =
    host.activePromptSessions.has(sessionId) && neverConfirmedRunning;
  const bootstrapForForeignTurn =
    !host.activePromptSessions.has(sessionId) &&
    neverConfirmedRunning &&
    host.transcriptRunningSessions.has(sessionId);
  const bootstrapIdleAfterWorking =
    update.updatedAt === undefined &&
    host.workingPhaseSessions.has(sessionId);
  if (
    running === false &&
    session.status !== "failed" &&
    !staleForActivePrompt &&
    !bootstrapForForeignTurn &&
    !bootstrapIdleAfterWorking &&
    !host.workingPhaseSessions.has(sessionId) &&
    !host.pendingAsyncWorkSessions.has(sessionId) &&
    !host.compactingSessions.has(sessionId)
  ) {
    const wasRunning = session.status === "running";
    if (session.status !== "idle") host.advanceRunRevision(sessionId);
    session.status = "idle";
    host.clearRunningLatches(sessionId);
    if (session.phase === "compacting") session.phase = undefined;
    if (
      wasRunning &&
      !host.cancellingSessions.has(sessionId) &&
      !host.locallyAbortedSessions.has(sessionId)
    )
      host.emitActivity(sessionId, "completed");
  }
  if (typeof update._meta?.gjcThinkingLevel === "string")
    session.thinking = update._meta.gjcThinkingLevel;
  const retry = retryFromMeta(update._meta);
  if (retry) session.retry = retry;
  else if (
    update._meta?.gjcRetryState !== undefined ||
    (phase !== undefined && phase !== "retrying")
  )
    delete session.retry;
  host.emitEvent({ type: "session.updated", session: { ...session } });
}
