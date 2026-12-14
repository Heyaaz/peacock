import type { SdkControlOperation } from "./gjc-sdk-control.js";
import type { AgentEvent, AgentSession, GoalOperation, GoalSnapshot, SessionProgress, SubagentSnapshot, SystemNoticeActivity, TranscriptItem } from "../shared/agent-contract.js";
import { endableWorkflow, parseSessionProgress } from "../shared/session-progress.js";
import type { GjcSdkCli } from "./gjc-sdk-cli.js";
import {
  boundedJson,
  cloneTranscriptItem,
  nowLabel,
  sameTranscriptItem,
  todoQueryErrorText,
  todoSnapshotPhases,
  todoSnapshotRowId,
  TodoSnapshotState,
} from "./gjc-sdk-foundation.js";

export const TODO_EVENT_POLL_BASE_MS = 30_000;

export const TODO_EVENT_POLL_MAX_MS = 120_000;

export const PROGRESS_REFRESH_MIN_MS = 4_000;

export const PROGRESS_STALE_MS = 30_000;

export const PROGRESS_WATCH_MS = 60_000;

export interface GoalTodoHost {
  querySessionItems(
    sessionId: string,
    query: string,
    input?: Record<string, unknown>,
    options?: { strict?: boolean },
  ): Promise<unknown[]>;
  readonly sessionSdkOperations: Map<string, Set<string>>;
  readonly progressWatchedAt: Map<string, number>;
  readonly sessionProgress: Map<string, { progress: SessionProgress | undefined; readAt: number }>;
  readonly disposed: boolean;
  readonly progressTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly progressReads: Map<string, Promise<void>>;
  readonly sessions: Map<string, AgentSession>;
  controlSession(
    sessionId: string,
    operation: SdkControlOperation,
    input: Record<string, unknown>,
    options?: { confirm?: boolean; idempotencyKey?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown> | undefined>;
  readonly sessionTodoSnapshots: Map<string, TodoSnapshotState>;
  readonly attachedSessions: Set<string>;
  readonly todoPollTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly todoPollAttempts: Map<string, number>;
  readonly todoReads: Map<string, Promise<unknown[] | undefined>>;
  markTranscriptRowDirty(sessionId: string, rowId: string): void;
  readonly transcripts: Map<string, TranscriptItem[]>;
  noteTranscriptEpoch(sessionId: string): void;
  readonly emitEvent: (event: AgentEvent) => void;
}

export async function getGoal(host: GoalTodoHost, sessionId: string): Promise<GoalSnapshot> {
  const [goalRows, todoRows, progress] = await Promise.all([
    host.querySessionItems(sessionId, "goal.list/get"),
    todoRowsForGoal(host, sessionId),
    progressForGoal(host, sessionId),
  ]);
  const state =
    goalRows[0] &&
    typeof goalRows[0] === "object" &&
    !Array.isArray(goalRows[0])
      ? (goalRows[0] as Record<string, unknown>)
      : undefined;
  const goal =
    state?.goal &&
    typeof state.goal === "object" &&
    !Array.isArray(state.goal)
      ? (state.goal as Record<string, unknown>)
      : undefined;
  const tasks = (todoRows ?? [])
    .flatMap((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return [];
      const value = row as Record<string, unknown>;
      return Array.isArray(value.tasks) ? value.tasks : [value];
    })
    .filter(
      (task): task is Record<string, unknown> =>
        Boolean(task) && typeof task === "object" && !Array.isArray(task),
    );
  const enabled = state?.enabled === true && Boolean(goal);
  const status =
    typeof goal?.status === "string"
      ? goal.status
      : typeof state?.mode === "string"
        ? state.mode
        : undefined;
  const live = enabled && status !== "dropped";
  return {
    enabled: live,
    ...(live &&
    (status === "active" || status === "paused" || status === "complete")
      ? { mode: status }
      : {}),
    ...(live && typeof goal?.objective === "string"
      ? { objective: goal.objective }
      : {}),
    completed: tasks.filter((task) => task.status === "completed").length,
    total: tasks.length,
    ...(live && tasks.length > 0
      ? {
          tasks: tasks.flatMap((task) =>
            typeof task.content === "string"
              ? [{
                  content: task.content,
                  ...(typeof task.status === "string" ? { status: task.status } : {}),
                }]
              : [],
          ),
        }
      : {}),
    ...(progress ? { progress } : {}),
  };
}

async function progressForGoal(
  host: GoalTodoHost,
  sessionId: string,
): Promise<SessionProgress | undefined> {
  if (!host.sessionSdkOperations.get(sessionId)?.has("session.progress"))
    return undefined;
  host.progressWatchedAt.set(sessionId, Date.now());
  const cached = host.sessionProgress.get(sessionId);
  if (!cached) {
    await readProgress(host, sessionId);
    return host.sessionProgress.get(sessionId)?.progress;
  }
  if (Date.now() - cached.readAt >= PROGRESS_STALE_MS)
    requestProgressRefresh(host, sessionId);
  return cached.progress;
}

export function requestProgressRefresh(host: GoalTodoHost, sessionId: string): void {
  if (
    host.disposed ||
    host.progressTimers.has(sessionId) ||
    !host.sessionSdkOperations.get(sessionId)?.has("session.progress") ||
    Date.now() - (host.progressWatchedAt.get(sessionId) ?? -Infinity) >
      PROGRESS_WATCH_MS
  )
    return;
  const readAt = host.sessionProgress.get(sessionId)?.readAt ?? 0;
  const delay = Math.max(0, readAt + PROGRESS_REFRESH_MIN_MS - Date.now());
  const timer = setTimeout(() => {
    host.progressTimers.delete(sessionId);
    void readProgress(host, sessionId);
  }, delay);
  host.progressTimers.set(sessionId, timer);
}

function readProgress(host: GoalTodoHost, sessionId: string): Promise<void> {
  const inflight = host.progressReads.get(sessionId);
  if (inflight) return inflight;
  const read = (async () => {
    let progress: SessionProgress | undefined;
    let failed = false;
    try {
      const items = await host.querySessionItems(
        sessionId,
        "session.progress",
        {},
        { strict: true },
      );
      progress = items
        .map(parseSessionProgress)
        .find((item): item is SessionProgress => item !== undefined);
    } catch {
      failed = true;
    }
    if (host.disposed || !host.sessions.has(sessionId)) return;
    const previous = host.sessionProgress.get(sessionId);
    host.sessionProgress.set(sessionId, {
      progress: failed ? previous?.progress : progress,
      readAt: Date.now(),
    });
  })().finally(() => {
    if (host.progressReads.get(sessionId) === read)
      host.progressReads.delete(sessionId);
  });
  host.progressReads.set(sessionId, read);
  return read;
}

export function clearProgress(host: GoalTodoHost, sessionId: string): void {
  const timer = host.progressTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  host.progressTimers.delete(sessionId);
  host.sessionProgress.delete(sessionId);
  host.progressReads.delete(sessionId);
  host.progressWatchedAt.delete(sessionId);
}

export async function operateGoal(
  host: GoalTodoHost,
  sessionId: string,
  operation: GoalOperation,
): Promise<GoalSnapshot> {
  await host.controlSession(sessionId, "mode.goal.operate", {
    op: operation,
  });
  return getGoal(host, sessionId);
}

export interface WorkflowEndHost extends GoalTodoHost {
  requireCli(): Promise<GjcSdkCli>;
  repoFor(sessionId: string): string;
}

export async function endWorkflow(
  host: WorkflowEndHost,
  sessionId: string,
  skill: string,
  stopRun: () => Promise<void>,
): Promise<GoalSnapshot> {
  const mode = endableWorkflow(skill);
  if (!mode) throw new Error("끝낼 수 없는 워크플로입니다.");
  const cli = await host.requireCli();
  await cli.clearWorkflow(sessionId, mode, { repo: host.repoFor(sessionId) });
  clearProgress(host, sessionId);
  let stopFailure: unknown;
  if (host.sessions.get(sessionId)?.status === "running") {
    try {
      await stopRun();
    } catch (error) {
      stopFailure = error;
    }
  }
  const snapshot = await getGoal(host, sessionId);
  if (snapshot.progress?.workflows.some((workflow) => workflow.skill === mode))
    throw new Error("GJC가 워크플로를 끝냈다고 답했지만 아직 진행 중으로 보입니다.");
  if (stopFailure)
    throw new Error(
      "워크플로는 끝냈지만 진행 중이던 응답을 멈췄는지 확인하지 못했습니다. 중지 버튼으로 다시 시도해 주세요.",
    );
  return snapshot;
}

async function todoRowsForGoal(host: GoalTodoHost, sessionId: string): Promise<unknown[]> {
  const snapshot = host.sessionTodoSnapshots.get(sessionId);
  if (host.attachedSessions.has(sessionId)) {
    clearTodoPoll(host, sessionId);
    if (snapshot) return snapshot.rows ?? [];
    return (await readTodoRecords(host, sessionId)) ?? [];
  }
  if (snapshot) {
    armTodoPoll(host, sessionId);
    return snapshot.rows ?? [];
  }
  const rows = (await readTodoRecords(host, sessionId)) ?? [];
  armTodoPoll(host, sessionId);
  return rows;
}

function armTodoPoll(host: GoalTodoHost, sessionId: string): void {
  if (
    host.disposed ||
    host.attachedSessions.has(sessionId) ||
    !host.sessions.has(sessionId) ||
    host.todoPollTimers.has(sessionId)
  )
    return;
  const attempt = host.todoPollAttempts.get(sessionId) ?? 0;
  const delay = Math.min(
    TODO_EVENT_POLL_MAX_MS,
    TODO_EVENT_POLL_BASE_MS * 2 ** attempt,
  );
  const timer = setTimeout(() => {
    host.todoPollTimers.delete(sessionId);
    if (
      host.disposed ||
      !host.sessions.has(sessionId) ||
      host.attachedSessions.has(sessionId)
    )
      return;
    host.todoPollAttempts.set(sessionId, attempt + 1);
    void readTodoRecords(host, sessionId).finally(() => {
      if (
        !host.disposed &&
        host.sessions.has(sessionId) &&
        !host.attachedSessions.has(sessionId)
      )
        armTodoPoll(host, sessionId);
    });
  }, delay);
  host.todoPollTimers.set(sessionId, timer);
}

export function clearTodoPoll(host: GoalTodoHost, sessionId: string): void {
  const timer = host.todoPollTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  host.todoPollTimers.delete(sessionId);
  host.todoPollAttempts.delete(sessionId);
}

export async function readTodoRecords(
  host: GoalTodoHost,
  sessionId: string,
): Promise<unknown[] | undefined> {
  const pending = host.todoReads.get(sessionId);
  if (pending) return pending;
  const read = queryTodoRecords(host, sessionId);
  host.todoReads.set(sessionId, read);
  try {
    return await read;
  } finally {
    if (host.todoReads.get(sessionId) === read) host.todoReads.delete(sessionId);
  }
}

async function queryTodoRecords(
  host: GoalTodoHost,
  sessionId: string,
): Promise<unknown[] | undefined> {
  const observedAt = nowLabel();
  let rows: unknown[] | undefined;
  let failure: string | undefined;
  try {
    rows = await host.querySessionItems(
      sessionId,
      "todo.list",
      {},
      { strict: true },
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (host.disposed || !host.sessions.has(sessionId)) return undefined;
  if (rows === undefined)
    publishTodoSnapshot(host, sessionId, { error: failure, observedAt });
  else publishTodoSnapshot(host, sessionId, { rows, observedAt });
  return rows;
}

function publishTodoSnapshot(
  host: GoalTodoHost,
  sessionId: string,
  observed:
    | { rows: unknown[]; observedAt: string }
    | { error: string | undefined; observedAt: string },
): void {
  const previous = host.sessionTodoSnapshots.get(sessionId);
  const header = ["- source: todo.list (strict read)"];
  let rows = previous?.rows;
  let json = previous?.json;
  let observedAt = previous?.observedAt;
  if ("rows" in observed) {
    const nextJson = boundedJson(observed.rows) ?? "[]";
    if (previous?.json === nextJson) return;
    rows = observed.rows;
    observedAt = observed.observedAt;
    json = nextJson;
    header.push(
      `- observed: ${observed.observedAt}`,
      `- records: ${observed.rows.length}`,
    );
  } else if (json !== undefined) {
    header.push(
      `- last success: ${observedAt ?? "unknown"}`,
      `- read failed: ${todoQueryErrorText(observed.error)}`,
      "- state: showing the last successful snapshot (stale)",
    );
  } else {
    header.push(
      `- observed: ${observed.observedAt}`,
      `- read failed: ${todoQueryErrorText(observed.error)}`,
      "- state: the todo store could not be read (this is not an empty list)",
    );
  }
  const row: SystemNoticeActivity = {
    id: todoSnapshotRowId(sessionId),
    kind: "system",
    sessionId,
    title: "Todos",
    content: [
      ...header,
      ...(json === undefined ? [] : ["```json", json, "```"]),
    ].join("\n"),
    createdAt: previous?.row.createdAt ?? nowLabel(),
    sourceType: "todo.list",
    ...("rows" in observed
      ? {
          todoPhases: todoSnapshotPhases(observed.rows),
          observedAt: observed.observedAt,
        }
      : {}),
  };
  host.sessionTodoSnapshots.set(sessionId, {
    row,
    ...(rows === undefined ? {} : { rows }),
    ...(json === undefined ? {} : { json }),
    ...(observedAt === undefined ? {} : { observedAt }),
  });
  publishAppRow(host, sessionId, row);
}

function publishAppRow(host: GoalTodoHost, sessionId: string, row: SystemNoticeActivity): void {
  host.markTranscriptRowDirty(sessionId, row.id);
  const items = host.transcripts.get(sessionId);
  if (items) {
    const index = items.findIndex((item) => item.id === row.id);
    const existing = index >= 0 ? items[index] : undefined;
    if (existing && sameTranscriptItem(existing, row)) return;
    if (index >= 0) items[index] = row;
    else items.push(row);
  }
  host.noteTranscriptEpoch(sessionId);
  host.emitEvent({
    type: "transcript.appended",
    item: cloneTranscriptItem(row),
  });
}

export async function listSubagents(host: GoalTodoHost, sessionId: string): Promise<SubagentSnapshot[]> {
  const declaredById = new Map<string, SubagentSnapshot>();
  for (const agent of (host.transcripts.get(sessionId) ?? []).flatMap(
    (item) => (item.kind === "tool" ? (item.subagents ?? []) : []),
  ))
    declaredById.set(agent.id, agent);
  return [...declaredById.values()];
}
