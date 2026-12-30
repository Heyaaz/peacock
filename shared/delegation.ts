import type { AgentKindId, TranscriptItem } from "./agent-contract.js";
import { launchOptions, type AgentLaunchOptions } from "./agent-launch.js";

export const DELEGATION_AGENTS = ["claude", "codex", "antigravity", "omp"] as const;

export type DelegationAgent = (typeof DELEGATION_AGENTS)[number];

export type DelegationAccess = "read" | "write";

export const DELEGATION_STATES = [
  "starting",
  "submitted",
  "running",
  "needs_user",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;

export type DelegationState = (typeof DELEGATION_STATES)[number];

export type DelegationResumeState = "starting" | "submitted" | "running";

export const DELEGATION_LIMITS = {
  perConductor: 3,
  total: 12,
  answerBytes: 16_000,
  taskBytes: 60_000,
  titleLength: 120,
  changedFiles: 500,
  attentionLength: 500,
  reasonLength: 1_000,
  history: 50,
  viewChangedFiles: 30,
} as const;

export const DELEGATION_CANCEL_TIMEOUT_MS = 10_000;
export const DELEGATION_WAKE_BATCH_MS = 2_000;
export const DELEGATION_WAIT_LEASE_MS = 6_000;
export const DELEGATION_WAKE_ATTEMPTS = 2;

export type DelegationWakeMark = "sending" | "sent" | "uncertain" | "failed";

export type DelegationWakeOutcome = "sent" | "failed" | "deferred" | "uncertain";

export const DELEGATION_WRITE_NOTE = "부모의 미커밋 변경은 포함되지 않음";
export const DELEGATION_MERGE_NOTE = "결과는 자동으로 합쳐지지 않으니 직접 확인해 합치세요";
export const DELEGATION_UNKNOWN_NOTE =
  "결과를 확정할 수 없으니 자동으로 다시 맡기지 말고 워커 세션에서 직접 확인하세요";
export const DELEGATION_INTERVENED_NOTE = "사용자가 이 워커에 직접 개입했습니다";
export const DELEGATION_AGY_AUTO_NOTE = "agy 설정에서 도구가 자동 허용되어 승인 없이 실행될 수 있습니다";
export const DELEGATION_AGY_AUTO_READ_NOTE =
  "작업 폴더와 저장소 쓰기는 막혀 있지만, agy 설정에서 도구가 자동 허용되어 그 밖의 경로 쓰기와 git push 같은 네트워크 작업은 승인 없이 실행될 수 있습니다";
export const DELEGATION_SNAPSHOT_NOTE =
  "커밋하지 않은 변경까지 snapshot 커밋에 담겨 있으니 snapshotDiff로 확인하고 가져오세요";
export const DELEGATION_SNAPSHOT_FAILED_NOTE = "스냅샷을 만들지 못했으니 워커 worktree에서 직접 확인하세요";
export const DELEGATION_PARTIAL_NOTE = "완료되지 않은 답입니다. 그대로 결론으로 쓰지 말고 확인하세요";
export const DELEGATION_NO_ANSWER_NOTE = "끝나기 전까지 받은 답이 없습니다";
export const DELEGATION_UNREAD_NOTE = "답을 읽지 못했습니다. 워커 세션이 남아 있으면 거기서 확인하세요";
export const DELEGATION_USER_CANCELLED_NOTE = "사용자가 이 워커를 중단했습니다";
export const DELEGATION_CODEX_RULES_NOTE = "Codex 규칙으로 허용한 명령은 읽기 전용에서도 실행됩니다";

export interface DelegationPermission {
  args: readonly string[];
  rejectToolKinds: readonly string[];
}

const CODEX_NO_UPDATE = ["-c", "check_for_update_on_startup=false"] as const;
const CODEX_USER_APPROVALS = ["-c", 'approvals_reviewer="user"'] as const;

const PERMISSIONS: Record<DelegationAgent, Record<DelegationAccess, DelegationPermission>> = {
  claude: {
    read: {
      args: ["--no-chrome", "--disallowedTools", "Edit", "Write", "NotebookEdit", "EnterWorktree"],
      rejectToolKinds: [],
    },
    write: {
      args: ["--no-chrome"],
      rejectToolKinds: [],
    },
  },
  codex: {
    read: {
      args: ["-s", "read-only", ...CODEX_NO_UPDATE, ...CODEX_USER_APPROVALS],
      rejectToolKinds: [],
    },
    write: {
      args: [...CODEX_NO_UPDATE],
      rejectToolKinds: [],
    },
  },
  antigravity: {
    read: {
      args: [],
      rejectToolKinds: ["edit", "delete", "move"],
    },
    write: {
      args: [],
      rejectToolKinds: [],
    },
  },
  omp: {
    read: {
      args: [],
      rejectToolKinds: [],
    },
    write: {
      args: [],
      rejectToolKinds: [],
    },
  },
};

export function isDelegationAgent(value: unknown): value is DelegationAgent {
  return typeof value === "string" && (DELEGATION_AGENTS as readonly string[]).includes(value);
}

export function delegationPermission(
  agent: AgentKindId,
  access: DelegationAccess,
): DelegationPermission | undefined {
  return isDelegationAgent(agent) ? PERMISSIONS[agent][access] : undefined;
}

const EDITING_MODES: Partial<Record<DelegationAgent, string>> = {
  claude: "acceptEdits",
  antigravity: "accept-edits",
};

export function delegatedLaunch(
  agent: DelegationAgent,
  preferred: unknown,
  model?: string,
  effort?: string,
): AgentLaunchOptions | undefined {
  let defaults: AgentLaunchOptions | undefined;
  try {
    defaults = launchOptions(agent, preferred);
  } catch {
    defaults = undefined;
  }
  const { permissionMode, ...rest } = defaults ?? {};
  const mode = permissionMode === "plan" ? EDITING_MODES[agent] : permissionMode;
  const launch: AgentLaunchOptions = {
    ...rest,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { permissionMode: mode } : {}),
  };
  return Object.keys(launch).length > 0 ? launch : undefined;
}

export interface DelegationRecord {
  id: string;
  requestId: string;
  conductorSessionId: string;
  agent: DelegationAgent;
  access: DelegationAccess;
  title: string;
  model?: string;
  effort?: string;
  base?: string;
  state: DelegationState;
  resumeState?: DelegationResumeState;
  sessionId?: string;
  workspace?: string;
  branch?: string;
  baseCommit?: string;
  repository?: string;
  snapshot?: string;
  snapshotError?: string;
  settledAt?: number;
  purge?: boolean;
  unconfirmed?: boolean;
  stopped?: boolean;
  sendStarted?: boolean;
  createdAt: number;
  updatedAt: number;
  activityAt: number;
  reason?: string;
  answer?: string;
  answerTruncated?: boolean;
  answerFile?: string;
  answerPartial?: boolean;
  answerUnread?: boolean;
  ending?: DelegationPendingEnding;
  changedFiles?: string[];
  attention?: string;
  notice?: string;
  userIntervened?: boolean;
  userCancelled?: boolean;
  seq: number;
  reportedSeq: number;
  wake?: DelegationWakeMark;
  wakeAttempts?: number;
  releasedAt?: number;
  sessionGone?: boolean;
  worktreeGone?: boolean;
}

export interface DelegationRemains {
  unread?: boolean;
  answer?: string;
  truncated?: boolean;
  answerFile?: string;
  changedFiles?: string[];
  snapshot?: string;
  snapshotError?: string;
}

export type DelegationEnding =
  | { type: "failed"; reason: string; remains?: DelegationRemains }
  | { type: "cancelled"; remains?: DelegationRemains }
  | { type: "unknown"; reason: string; remains?: DelegationRemains }
  | { type: "stop_unconfirmed"; reason: string; afterFailure?: boolean; remains?: DelegationRemains };

export interface DelegationPendingEnding {
  type: DelegationEnding["type"];
  reason?: string;
  afterFailure?: boolean;
  notice?: string;
  turns?: number;
}

export type DelegationEvent =
  | DelegationEnding
  | { type: "workspace"; workspace: string; branch?: string; baseCommit?: string; repository?: string }
  | { type: "session"; sessionId: string }
  | { type: "submitted" }
  | { type: "working" }
  | { type: "needs_user"; summary: string; stopped?: boolean }
  | { type: "resumed" }
  | ({ type: "answered"; answer: string } & DelegationRemains)
  | { type: "cancel_requested"; byUser?: boolean }
  | { type: "stop_confirmed" }
  | { type: "user_message" };

export function isDelegationSettled(state: DelegationState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled" || state === "unknown";
}

function clip(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function settle(
  record: DelegationRecord,
  state: "completed" | "failed" | "cancelled" | "unknown",
  at: number,
  patch: Partial<DelegationRecord> = {},
): DelegationRecord {
  const next: DelegationRecord = {
    ...record,
    ...patch,
    state,
    updatedAt: at,
    activityAt: at,
    settledAt: at,
    seq: record.seq + 1,
  };
  delete next.resumeState;
  delete next.attention;
  delete next.stopped;
  delete next.ending;
  return next;
}

function changesPatch({ changedFiles, snapshot, snapshotError }: DelegationRemains): Partial<DelegationRecord> {
  return {
    ...(changedFiles ? { changedFiles } : {}),
    ...(snapshot ? { snapshot } : {}),
    ...(snapshotError ? { snapshotError: clip(snapshotError, DELEGATION_LIMITS.reasonLength) } : {}),
  };
}

function answerPatch({ answer, truncated, answerFile }: DelegationRemains): Partial<DelegationRecord> {
  if (!answer?.trim()) return {};
  return {
    answer,
    ...(truncated ? { answerTruncated: true } : {}),
    ...(answerFile ? { answerFile } : {}),
  };
}

function remainsPatch(remains: DelegationRemains = {}): Partial<DelegationRecord> {
  const answer = answerPatch(remains);
  const unread = remains.unread ? { answerUnread: true } : {};
  return { ...answer, ...(answer.answer === undefined ? unread : { answerPartial: true }), ...changesPatch(remains) };
}

export function holdsDelegationSlot(record: DelegationRecord): boolean {
  return !isDelegationSettled(record.state) || record.unconfirmed === true;
}

export function isDelegationAcknowledged(record: DelegationRecord): boolean {
  if (record.unconfirmed) return false;
  if (record.state === "completed") return record.reportedSeq >= record.seq;
  return record.state === "failed" || record.state === "cancelled";
}

export function isDelegationResting(record: DelegationRecord): boolean {
  if (!isDelegationAcknowledged(record) || record.userIntervened) return false;
  const untouched = record.access === "read" || record.worktreeGone === true;
  if (record.state === "completed") return untouched || record.changedFiles?.length === 0;
  return record.state === "cancelled" && untouched;
}

export function hasLiveBaseReference(records: Iterable<DelegationRecord>, id: string): boolean {
  for (const candidate of records)
    if (candidate.base === id && (holdsDelegationSlot(candidate) || candidate.state === "unknown")) return true;
  return false;
}

export function applyDelegationEvent(
  record: DelegationRecord,
  event: DelegationEvent,
  at: number,
): DelegationRecord {
  if (event.type === "user_message")
    return record.userIntervened ? record : { ...record, userIntervened: true, updatedAt: at, activityAt: at };
  if (event.type === "session")
    return record.sessionId ? record : { ...record, sessionId: event.sessionId, updatedAt: at, activityAt: at };
  if (event.type === "workspace")
    return {
      ...record,
      workspace: event.workspace,
      ...(event.branch ? { branch: event.branch } : {}),
      ...(event.baseCommit ? { baseCommit: event.baseCommit } : {}),
      ...(event.repository ? { repository: event.repository } : {}),
      updatedAt: at,
      activityAt: at,
    };
  if (event.type === "stop_confirmed") {
    if (!record.unconfirmed) return record;
    const next: DelegationRecord = { ...record, updatedAt: at };
    delete next.unconfirmed;
    return next;
  }
  if (event.type === "stop_unconfirmed") {
    if (record.state === "failed" && event.afterFailure && !record.unconfirmed)
      return {
        ...record,
        unconfirmed: true,
        reason: clip(`${record.reason}. ${event.reason}`, DELEGATION_LIMITS.reasonLength),
        updatedAt: at,
      };
    if (record.state === "completed" || record.state === "failed" || record.state === "unknown") return record;
    if (record.state === "cancelled")
      return {
        ...record,
        state: "unknown",
        unconfirmed: true,
        reason: clip(event.reason, DELEGATION_LIMITS.reasonLength),
        updatedAt: at,
      };
    return settle(record, "unknown", at, {
      ...remainsPatch(event.remains),
      reason: clip(event.reason, DELEGATION_LIMITS.reasonLength),
      unconfirmed: true,
    });
  }
  if (isDelegationSettled(record.state)) return record;
  const cancelling = record.state === "cancelling";
  switch (event.type) {
    case "submitted":
      if (record.state === "starting") return { ...record, state: "submitted", updatedAt: at, activityAt: at };
      if (record.state === "needs_user" && record.resumeState === "starting")
        return { ...record, resumeState: "submitted", updatedAt: at, activityAt: at };
      return record;
    case "working":
      if (record.state === "submitted") return { ...record, state: "running", updatedAt: at, activityAt: at };
      if (record.state === "running") return { ...record, activityAt: at };
      return record;
    case "needs_user": {
      if (cancelling) return record;
      const attention = clip(event.summary, DELEGATION_LIMITS.attentionLength);
      const stopped = event.stopped === true;
      if (record.state === "needs_user") {
        if (record.stopped) return { ...record, updatedAt: at, activityAt: at };
        const next: DelegationRecord = { ...record, attention, updatedAt: at, activityAt: at };
        return stopped ? { ...next, stopped, seq: record.seq + 1 } : next;
      }
      return {
        ...record,
        state: "needs_user",
        resumeState: record.state as DelegationResumeState,
        attention,
        ...(stopped ? { stopped } : {}),
        updatedAt: at,
        activityAt: at,
        seq: record.seq + 1,
      };
    }
    case "resumed": {
      if (record.state !== "needs_user") return record;
      const resume = record.resumeState === "starting" ? "starting" : "running";
      const next: DelegationRecord = { ...record, state: resume, updatedAt: at, activityAt: at };
      delete next.resumeState;
      delete next.attention;
      delete next.stopped;
      return next;
    }
    case "answered": {
      if (cancelling) return settle(record, "cancelled", at);
      const submitted =
        record.state === "submitted" ||
        record.state === "running" ||
        (record.state === "needs_user" && record.resumeState !== "starting");
      if (!submitted) return record;
      if (!event.answer.trim()) return settle(record, "failed", at, { reason: "no_answer", ...changesPatch(event) });
      return settle(record, "completed", at, { ...answerPatch(event), ...changesPatch(event) });
    }
    case "failed":
      return cancelling
        ? settle(record, "cancelled", at, remainsPatch(event.remains))
        : settle(record, "failed", at, {
            ...remainsPatch(event.remains),
            reason: clip(event.reason, DELEGATION_LIMITS.reasonLength),
          });
    case "cancel_requested": {
      if (cancelling) return record;
      const next: DelegationRecord = {
        ...record,
        ...(event.byUser ? { userCancelled: true } : {}),
        state: "cancelling",
        updatedAt: at,
        activityAt: at,
      };
      delete next.resumeState;
      delete next.attention;
      delete next.stopped;
      return next;
    }
    case "cancelled":
      return cancelling ? settle(record, "cancelled", at, remainsPatch(event.remains)) : record;
    case "unknown":
      return settle(record, "unknown", at, {
        ...remainsPatch(event.remains),
        reason: clip(event.reason, DELEGATION_LIMITS.reasonLength),
      });
  }
}

export function isDelegationUnreceived(record: DelegationRecord): boolean {
  return (
    (record.state === "completed" ||
      record.state === "failed" ||
      record.state === "unknown" ||
      (record.state === "cancelled" && record.userCancelled === true)) &&
    record.seq > record.reportedSeq
  );
}

export function unreceivedDelegations(
  records: Iterable<DelegationRecord>,
  conductorSessionId: string,
): DelegationRecord[] {
  return [...records].filter(
    (record) => record.conductorSessionId === conductorSessionId && isDelegationUnreceived(record),
  );
}

export function wakeCandidates(
  records: Iterable<DelegationRecord>,
  conductorSessionId: string,
): DelegationRecord[] {
  return unreceivedDelegations(records, conductorSessionId).filter((record) => !record.wake);
}

export function markDelegationWake(
  record: DelegationRecord,
  outcome: DelegationWakeOutcome,
): DelegationRecord {
  const next: DelegationRecord = { ...record };
  delete next.wake;
  if (outcome === "sent" || outcome === "uncertain") next.wake = outcome;
  if (outcome === "failed") {
    next.wakeAttempts = (record.wakeAttempts ?? 0) + 1;
    if (next.wakeAttempts >= DELEGATION_WAKE_ATTEMPTS) next.wake = "failed";
  }
  return next;
}

const WAKE_SAFE_ID = /^dlg-[A-Za-z0-9-]{1,64}$/u;

const WAKE_ENTRY = String.raw`dlg-[A-Za-z0-9-]+ \([a-z_]+\)`;
const WAKE_OPENING = String.raw`^\[(?:Themis|Peacock)\] (?:맡긴 위임이 끝났습니다|Delegations finished): `;
const WAKE_CLOSING = String.raw`\. (?:wait 도구로 결과를 받으세요\.|Collect the results with the wait tool\.)$`;
const WAKE_TEXT = new RegExp(`${WAKE_OPENING}${WAKE_ENTRY}(?:, ${WAKE_ENTRY})*${WAKE_CLOSING}`, "u");
const WAKE_CUT = new RegExp(`${WAKE_OPENING}(?:${WAKE_ENTRY}, ){4,}`, "u");

export function isDelegationWakeText(text: string): boolean {
  return WAKE_TEXT.test(text.trim());
}

export function isDelegationWakeSummary(text: string): boolean {
  return isDelegationWakeText(text) || WAKE_CUT.test(text);
}

export function isDelegationWake(item: TranscriptItem): boolean {
  return item.kind === "message" && item.role === "user" && !item.images?.length && isDelegationWakeText(item.content);
}

export function wakeList(records: readonly DelegationRecord[]): string {
  return records
    .filter((record) => WAKE_SAFE_ID.test(record.id))
    .map((record) => `${record.id} (${record.state})`)
    .join(", ");
}

export function prunableDelegations(
  records: readonly DelegationRecord[],
  limit: number = DELEGATION_LIMITS.history,
): DelegationRecord[] {
  const inUse = new Set(
    records.filter((record) => !isDelegationSettled(record.state)).map((record) => record.base),
  );
  const finished = records
    .filter((record) => !holdsDelegationSlot(record))
    .reverse()
    .sort((left, right) => (right.settledAt ?? right.updatedAt) - (left.settledAt ?? left.updatedAt));
  const kept = new Map<string, number>();
  const doomed: DelegationRecord[] = [];
  for (const record of finished) {
    const count = kept.get(record.conductorSessionId) ?? 0;
    if (!record.purge && count < limit) {
      kept.set(record.conductorSessionId, count + 1);
      continue;
    }
    if (!inUse.has(record.id)) doomed.push(record);
  }
  return doomed;
}

export function delegationLimitFault(
  records: Iterable<DelegationRecord>,
  conductorSessionId: string,
): "conductor_limit" | "total_limit" | null {
  let total = 0;
  let own = 0;
  for (const record of records) {
    if (!holdsDelegationSlot(record)) continue;
    total += 1;
    if (record.conductorSessionId === conductorSessionId) own += 1;
  }
  if (own >= DELEGATION_LIMITS.perConductor) return "conductor_limit";
  if (total >= DELEGATION_LIMITS.total) return "total_limit";
  return null;
}

export function truncateAnswer(
  text: string,
  limit: number = DELEGATION_LIMITS.answerBytes,
): { text: string; truncated: boolean } {
  if (text.length * 3 <= limit) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > limit) return { text: text.slice(0, end), truncated: true };
    bytes += size;
    end += character.length;
  }
  return { text, truncated: false };
}

export interface DelegationTurnAnswer {
  text: string;
  closed: boolean;
  userMessages: number;
}

function answerOf(items: readonly TranscriptItem[]): { text: string; closed: boolean } {
  const collected: string[] = [];
  let closed = false;
  let last = true;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "tool") {
      if (collected.length > 0) break;
      last = false;
      continue;
    }
    if (item.kind !== "message" || item.role !== "assistant" || !item.content.trim()) continue;
    if (collected.length === 0) closed = last && item.streaming !== true;
    collected.unshift(item.content);
  }
  return { text: collected.join("\n\n"), closed };
}

export function turnAnswer(
  items: readonly TranscriptItem[],
  options: { earlierTurns?: boolean } = {},
): DelegationTurnAnswer {
  const starts: number[] = [];
  items.forEach((item, index) => {
    if (item.kind === "message" && item.role === "user") starts.push(index);
  });
  const userMessages = starts.length;
  let end = items.length;
  for (let turn = starts.length - 1; turn >= -1; turn -= 1) {
    const start = turn < 0 ? 0 : starts[turn]! + 1;
    const answer = answerOf(items.slice(start, end));
    if (answer.text || !options.earlierTurns || turn < 0) return { ...answer, userMessages };
    end = starts[turn]!;
  }
  return { text: "", closed: false, userMessages };
}

const NOTICE_TEXT_LENGTH = 300;

export function partialAnswer(items: readonly TranscriptItem[], notice?: string): string {
  const omitted = notice?.trim();
  return items
    .flatMap((item) => {
      if (item.kind !== "message" || item.role !== "assistant") return [];
      const said = item.content.trim();
      return !said || said === omitted || said.slice(0, NOTICE_TEXT_LENGTH) === omitted ? [] : [item.content];
    })
    .join("\n\n");
}

export interface DelegationView {
  id: string;
  agent: DelegationAgent;
  title: string;
  access: DelegationAccess;
  state: DelegationState;
  effort?: string;
  answer?: string;
  answerTruncated: boolean;
  answerFile?: string;
  answerPartial?: boolean;
  workspace?: string;
  branch?: string;
  changedFiles?: string[];
  changedFileCount?: number;
  alreadyReported?: boolean;
  baseCommit?: string;
  snapshot?: string;
  snapshotDiff?: string;
  snapshotError?: string;
  attention?: string;
  idleSeconds?: number;
  reason?: string;
  note?: string;
  seq: number;
}

export function delegationNote(record: DelegationRecord): string | undefined {
  const unfinished = isDelegationSettled(record.state) && record.state !== "completed";
  const notes = [
    ...(record.answerPartial ? [DELEGATION_PARTIAL_NOTE] : []),
    ...(unfinished && !record.answer
      ? [record.answerUnread ? DELEGATION_UNREAD_NOTE : DELEGATION_NO_ANSWER_NOTE]
      : []),
    ...(record.userCancelled ? [DELEGATION_USER_CANCELLED_NOTE] : []),
    ...(record.access === "write" ? [DELEGATION_WRITE_NOTE, DELEGATION_MERGE_NOTE] : []),
    ...(record.snapshot ? [DELEGATION_SNAPSHOT_NOTE] : []),
    ...(record.snapshotError ? [DELEGATION_SNAPSHOT_FAILED_NOTE] : []),
    ...(record.state === "unknown" ? [DELEGATION_UNKNOWN_NOTE] : []),
    ...(record.userIntervened ? [DELEGATION_INTERVENED_NOTE] : []),
    ...(record.notice ? [record.notice] : []),
  ];
  return notes.length > 0 ? notes.join(". ") : undefined;
}

export function delegationView(record: DelegationRecord, now: number): DelegationView {
  const note = delegationNote(record);
  return {
    id: record.id,
    agent: record.agent,
    title: record.title,
    access: record.access,
    state: record.state,
    ...(record.effort ? { effort: record.effort } : {}),
    ...(record.answer !== undefined ? { answer: record.answer } : {}),
    answerTruncated: record.answerTruncated === true,
    ...(record.answerFile ? { answerFile: record.answerFile } : {}),
    ...(record.answerPartial ? { answerPartial: true } : {}),
    ...(record.workspace ? { workspace: record.workspace } : {}),
    ...(record.branch ? { branch: record.branch } : {}),
    ...(record.changedFiles ? { changedFiles: record.changedFiles.slice(0, DELEGATION_LIMITS.viewChangedFiles) } : {}),
    ...(record.changedFiles && record.changedFiles.length > DELEGATION_LIMITS.viewChangedFiles
      ? { changedFileCount: record.changedFiles.length }
      : {}),
    ...(record.baseCommit ? { baseCommit: record.baseCommit } : {}),
    ...(record.snapshot ? { snapshot: record.snapshot } : {}),
    ...(record.snapshot && record.baseCommit
      ? { snapshotDiff: `git diff ${record.baseCommit}..${record.snapshot}` }
      : {}),
    ...(record.snapshotError ? { snapshotError: record.snapshotError } : {}),
    ...(record.attention ? { attention: record.attention } : {}),
    ...(isDelegationSettled(record.state)
      ? {}
      : { idleSeconds: Math.max(0, Math.floor((now - record.activityAt) / 1000)) }),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(note ? { note } : {}),
    seq: record.seq,
  };
}

const OPTIONAL_STRINGS = [
  "model",
  "effort",
  "base",
  "sessionId",
  "workspace",
  "branch",
  "baseCommit",
  "repository",
  "snapshot",
  "snapshotError",
  "reason",
  "answer",
  "answerFile",
  "attention",
  "notice",
] as const;

function parsePendingEnding(value: unknown): DelegationPendingEnding | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { type, reason, afterFailure, notice, turns } = value as Record<string, unknown>;
  if (type !== "failed" && type !== "cancelled" && type !== "unknown" && type !== "stop_unconfirmed") return undefined;
  if (type !== "cancelled" && typeof reason !== "string") return undefined;
  return {
    type,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(afterFailure === true ? { afterFailure } : {}),
    ...(typeof notice === "string" ? { notice } : {}),
    ...(typeof turns === "number" && Number.isInteger(turns) && turns > 0 ? { turns } : {}),
  };
}

export function parseDelegationRecord(value: unknown): DelegationRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const entry = source[key];
    return typeof entry === "string" && entry ? entry : undefined;
  };
  const count = (key: string): number | undefined => {
    const entry = source[key];
    return typeof entry === "number" && Number.isFinite(entry) && entry >= 0 ? entry : undefined;
  };
  const id = text("id");
  const requestId = text("requestId");
  const conductorSessionId = text("conductorSessionId");
  const title = text("title");
  const createdAt = count("createdAt");
  const updatedAt = count("updatedAt");
  const activityAt = count("activityAt");
  const seq = count("seq");
  const reportedSeq = count("reportedSeq");
  const { agent, access, state, resumeState, changedFiles } = source;
  if (
    !id ||
    !requestId ||
    !conductorSessionId ||
    !title ||
    createdAt === undefined ||
    updatedAt === undefined ||
    activityAt === undefined ||
    seq === undefined ||
    reportedSeq === undefined ||
    !isDelegationAgent(agent) ||
    (access !== "read" && access !== "write") ||
    !(DELEGATION_STATES as readonly unknown[]).includes(state)
  )
    return undefined;
  const record: DelegationRecord = {
    id,
    requestId,
    conductorSessionId,
    title,
    agent,
    access,
    state: state as DelegationState,
    createdAt,
    updatedAt,
    activityAt,
    seq,
    reportedSeq,
  };
  for (const key of OPTIONAL_STRINGS) {
    const entry = source[key];
    if (typeof entry === "string") record[key] = entry;
  }
  if (resumeState === "starting" || resumeState === "submitted" || resumeState === "running")
    record.resumeState = resumeState;
  if (Array.isArray(changedFiles))
    record.changedFiles = changedFiles.filter((entry): entry is string => typeof entry === "string");
  if (source.answerTruncated === true) record.answerTruncated = true;
  if (source.answerPartial === true) record.answerPartial = true;
  if (source.answerUnread === true) record.answerUnread = true;
  const ending = isDelegationSettled(record.state) ? undefined : parsePendingEnding(source.ending);
  if (ending) record.ending = ending;
  if (source.userIntervened === true) record.userIntervened = true;
  if (source.userCancelled === true) record.userCancelled = true;
  const wake = source.wake;
  if (wake === "sending" || wake === "sent" || wake === "uncertain" || wake === "failed") record.wake = wake;
  const attempts = count("wakeAttempts");
  if (attempts !== undefined) record.wakeAttempts = attempts;
  const settledAt = count("settledAt");
  if (settledAt !== undefined) record.settledAt = settledAt;
  if (source.purge === true) record.purge = true;
  if (source.unconfirmed === true && (state === "unknown" || state === "failed")) record.unconfirmed = true;
  if (source.stopped === true && state === "needs_user") record.stopped = true;
  if (source.sendStarted === true) record.sendStarted = true;
  const releasedAt = count("releasedAt");
  if (releasedAt !== undefined) record.releasedAt = releasedAt;
  if (source.sessionGone === true) record.sessionGone = true;
  if (source.worktreeGone === true) record.worktreeGone = true;
  return record;
}

export function parseDelegationStore(raw: string): {
  records: DelegationRecord[];
  wakeOff: string[];
  workers: string[];
  interrupted: string[];
  dropped: number;
  corrupt: boolean;
} {
  const unreadable = () => ({ records: [], wakeOff: [], workers: [], interrupted: [], dropped: 0, corrupt: true });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unreadable();
  }
  const entries = (parsed as { delegations?: unknown } | null)?.delegations;
  if (!Array.isArray(entries)) return unreadable();
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  const wakeOff = names((parsed as { wakeOff?: unknown }).wakeOff);
  const workers = names((parsed as { workers?: unknown }).workers);
  const interrupted = names((parsed as { interrupted?: unknown }).interrupted);
  const records: DelegationRecord[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const entry of entries) {
    const record = parseDelegationRecord(entry);
    if (!record || seen.has(record.id)) {
      dropped += 1;
      continue;
    }
    seen.add(record.id);
    records.push(record);
  }
  return { records, wakeOff, workers, interrupted, dropped, corrupt: false };
}

export function serializeDelegationStore(
  records: Iterable<DelegationRecord>,
  wakeOff: Iterable<string> = [],
  workers: Iterable<string> = [],
  interrupted: Iterable<string> = [],
): string {
  return JSON.stringify({
    delegations: [...records],
    wakeOff: [...wakeOff],
    workers: [...workers],
    interrupted: [...interrupted],
  });
}
