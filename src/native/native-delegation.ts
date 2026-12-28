import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AgentEvent,
  ManagedWorktree,
  MessageDelivery,
  TranscriptItem,
} from "../../shared/agent-contract";
import type { AgentLaunchOptions } from "../../shared/agent-launch";
import { launchOptionsFault } from "../../shared/agent-launch";
import {
  DELEGATION_AGENTS,
  DELEGATION_CANCEL_TIMEOUT_MS,
  DELEGATION_CODEX_RULES_NOTE,
  DELEGATION_LIMITS,
  DELEGATION_WAIT_LEASE_MS,
  DELEGATION_WAKE_BATCH_MS,
  applyDelegationEvent,
  delegationLimitFault,
  delegationNote,
  delegationPermission,
  delegationView,
  isDelegationAgent,
  isDelegationSettled,
  isDelegationUnreceived,
  markDelegationWake,
  parseDelegationStore,
  prunableDelegations,
  serializeDelegationStore,
  truncateAnswer,
  turnAnswer,
  unreceivedDelegations,
  wakeCandidates,
  wakeList,
  type DelegationAccess,
  type DelegationAgent,
  type DelegationEvent,
  type DelegationPermission,
  type DelegationRecord,
  type DelegationTurnAnswer,
  type DelegationView,
  type DelegationWakeOutcome,
} from "../../shared/delegation";
import { nativeDataDir, nativeStoreRead, nativeStoreWrite } from "./native-bridge";
import { hostFormat } from "./native-host-text";
import { createNativeWorktree } from "./native-worktree";

export const DELEGATION_STORE_FILE = "delegations.json";
export const DELEGATION_BACKUP_FILE = "delegations.damaged.json";
export const DELEGATION_REQUEST_EVENT = "delegate:request";

const ANSWER_DELAYS = [0, 250, 500, 1_000, 2_000, 4_000] as const;
const WORKSPACE_WAIT_MS = 10_000;
const CANCEL_REPLY_MS = 15_000;
const WAIT_ID_LIMIT = 12;
const RESTART_REASON = "앱이 다시 시작되어 이 위임의 결과를 확인하지 못했습니다";
const UNCONFIRMED_STOP_REASON = "일꾼 세션의 중단을 확인하지 못했습니다";
const STOPPED_BY_USER = "사용자가 일꾼을 멈췄습니다";
const UNSENT_REASON = "앱이 다시 시작되어 작업을 보내지 못했습니다. 일꾼 터미널에서 직접 입력하거나 취소해 주세요";
const UNSENT_CHAT_REASON = "앱이 다시 시작되어 작업을 보내지 못했습니다. 일꾼 채팅에서 직접 입력하거나 취소해 주세요";
const UNCONFIRMED_SEND_REASON = "앱이 다시 시작되어 작업이 전달됐는지 확인하지 못했습니다";

export interface DelegationConductor {
  sessionId: string;
  workspace: string;
  planMode: boolean;
}

export interface DelegationAgentOption {
  id: DelegationAgent;
  available: boolean;
  reason?: string;
}

export interface DelegationSessionRequest {
  delegationId: string;
  conductorSessionId: string;
  agent: DelegationAgent;
  access: DelegationAccess;
  title: string;
  model?: string;
  launch?: AgentLaunchOptions;
  workspace: string;
  worktree?: ManagedWorktree;
  permission: DelegationPermission;
}

export type DelegationSignal =
  | {
      type: "turn";
      sessionId: string;
      outcome: "completed" | "failed" | "cancelled" | "limit";
      detail?: string;
    }
  | { type: "working"; sessionId: string }
  | { type: "idle"; sessionId: string }
  | { type: "needs_user"; sessionId: string; summary?: string }
  | { type: "user_message"; sessionId: string }
  | { type: "exited"; sessionId: string; exitCode?: number | null; killed?: boolean; resumable?: boolean }
  | { type: "deleted"; sessionId: string }
  | { type: "conductor"; sessionId: string };

export interface DelegationConductorState {
  activity: "idle" | "working" | "waiting" | "gone";
  interrupted: boolean;
}

export type DelegationInputState = "empty" | "draft" | "unknown";

export interface DelegationSessionState {
  activity: "working" | "waiting" | "idle" | "exited" | "missing";
  turnCompleted?: boolean;
  running?: boolean;
  unsent?: boolean;
}

export interface DelegationWorktreeRequest {
  id: string;
  workspace: string;
  baseRef?: string;
}

export interface DelegationWorktree {
  worktree: ManagedWorktree;
  baseCommit?: string;
}

export interface DelegationGit {
  createWorktree(request: DelegationWorktreeRequest): Promise<DelegationWorktree>;
  changedFiles(workspace: string, baseCommit: string, snapshot?: string): Promise<string[]>;
  snapshot(workspace: string, id: string): Promise<string>;
  deleteSnapshot(repository: string, id: string): Promise<void>;
}

export interface DelegationHost extends DelegationGit {
  conductor(sessionId: string): Promise<DelegationConductor | undefined>;
  agents(): Promise<DelegationAgentOption[]>;
  createSession(request: DelegationSessionRequest): Promise<{ sessionId: string }>;
  sendFirstMessage(sessionId: string, text: string): Promise<MessageDelivery>;
  interrupt(sessionId: string): Promise<boolean>;
  terminate(sessionId: string): Promise<void>;
  inspect(sessionId: string): Promise<DelegationSessionState>;
  transcript(sessionId: string): Promise<TranscriptItem[]>;
  onSignal(listener: (signal: DelegationSignal) => void): () => void;
  revokeConductor?(sessionId: string): Promise<void>;
  notice?(agent: DelegationAgent, access: DelegationAccess): Promise<string | undefined>;
  conductorState(sessionId: string): Promise<DelegationConductorState>;
  inputState(sessionId: string): Promise<DelegationInputState>;
  wake(sessionId: string, text: string): Promise<DelegationWakeOutcome>;
}

export interface DelegationRequest {
  sessionId: string;
  requestId: string;
  tool: string;
  args: unknown;
}

export type DelegationResponse =
  | { result: unknown }
  | { error: { code: string; message: string; retryable: boolean } };

export interface DelegationCoordinatorOptions {
  host: DelegationHost;
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
  deleteStore?: (name: string) => Promise<void>;
  dataDir?: () => Promise<string>;
  now?: () => number;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  wakeDelayMs?: number;
  waitLeaseMs?: number;
}

export interface DelegationCoordinator {
  start(): Promise<void>;
  handle(request: DelegationRequest): Promise<DelegationResponse>;
  list(): DelegationRecord[];
  unreceived(conductorSessionId: string): DelegationRecord[];
  isWorker(sessionId: string): boolean;
  autoWake(conductorSessionId: string): boolean;
  setAutoWake(conductorSessionId: string, enabled: boolean): Promise<void>;
  onChanged(listener: (records: DelegationRecord[]) => void): () => void;
  idle(): Promise<void>;
  dispose(): void;
}

class DelegationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throughUserMessage(items: TranscriptItem[], count: number): TranscriptItem[] {
  let seen = 0;
  const end = items.findIndex((item) => item.kind === "message" && item.role === "user" && ++seen > count);
  return end < 0 ? items : items.slice(0, end);
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function optionalText(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new DelegationError("invalid_args", `${key}는 문자열이어야 합니다`);
  return value.trim() || undefined;
}

export function signalsOfAgentEvent(event: AgentEvent): DelegationSignal[] {
  if (event.type === "session.deleted") return [{ type: "deleted", sessionId: event.sessionId }];
  if (event.type === "session.activity") {
    if (event.category === "completed" || event.category === "failed")
      return [{ type: "turn", sessionId: event.sessionId, outcome: event.category }];
    if (event.category === "permission") return [{ type: "needs_user", sessionId: event.sessionId }];
    return [];
  }
  if (event.type !== "session.created" && event.type !== "session.updated") return [];
  const { id, status, phase } = event.session;
  if (status === "running" || phase === "compacting") return [{ type: "working", sessionId: id }];
  if (status === "waiting") return [{ type: "needs_user", sessionId: id }];
  if (status === "idle" || status === "failed") return [{ type: "idle", sessionId: id }];
  return [];
}

export function createNativeDelegationGit(
  invokeNative: typeof invoke = invoke,
  createWorktree: typeof createNativeWorktree = createNativeWorktree,
): DelegationGit {
  const git = async (args: string[], cwd: string): Promise<string> => {
    const raw = await invokeNative<{ stdout?: unknown; stderr?: unknown; code?: unknown }>("native_repo_run", {
      program: "git",
      args,
      cwd,
      timeoutMs: 120_000,
      keepTail: null,
    });
    if (raw?.code !== 0)
      throw new Error((typeof raw?.stderr === "string" && raw.stderr.trim()) || `git ${args[0]} failed`);
    return typeof raw.stdout === "string" ? raw.stdout : "";
  };
  const entries = (text: string): string[] => text.split("\0").filter((entry) => entry.length > 0);
  return {
    createWorktree: async ({ id, workspace, baseRef }) => {
      const branch = `peacock/delegate-${id}`;
      if (baseRef) {
        const root = (await git(["rev-parse", "--show-toplevel"], workspace)).trim();
        await git(["branch", branch, baseRef], root);
      }
      const created = await createWorktree(
        { workspace, branch, suffix: `delegate-${id}` },
        invokeNative,
        { readProjectSettings: async () => undefined },
      );
      const baseCommit = (await git(["rev-parse", "HEAD"], created.worktree.path)).trim();
      return { worktree: { ...created.worktree, createdBranch: true }, baseCommit };
    },
    changedFiles: async (workspace, baseCommit, snapshot) => {
      const listed = snapshot
        ? [git(["diff", "--name-only", "-z", baseCommit, snapshot, "--"], workspace)]
        : [
            git(["diff", "--name-only", "-z", baseCommit, "--"], workspace),
            git(["ls-files", "--others", "--exclude-standard", "-z"], workspace),
          ];
      return [...new Set((await Promise.all(listed)).flatMap(entries))]
        .sort()
        .slice(0, DELEGATION_LIMITS.changedFiles);
    },
    snapshot: async (workspace, id) => {
      const raw = await invokeNative<{ commit?: unknown }>("delegate_snapshot", { workspace, id });
      if (typeof raw?.commit !== "string" || !raw.commit) throw new Error("delegate_snapshot returned no commit");
      return raw.commit;
    },
    deleteSnapshot: async (repository, id) => {
      await invokeNative("delegate_snapshot_delete", { repository, id });
    },
  };
}

interface LaunchPlan {
  conductor: DelegationConductor;
  base?: DelegationRecord;
  task: string;
  ready: () => void;
}

export function createDelegationCoordinator(options: DelegationCoordinatorOptions): DelegationCoordinator {
  const host = options.host;
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const deleteStore =
    options.deleteStore ??
    (async (name: string): Promise<void> => {
      await invoke("delegate_discard_answer", { name });
    });
  const dataDir = options.dataDir ?? nativeDataDir;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID().replaceAll("-", "").slice(0, 12));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const wakeDelayMs = options.wakeDelayMs ?? DELEGATION_WAKE_BATCH_MS;
  const waitLeaseMs = options.waitLeaseMs ?? DELEGATION_WAIT_LEASE_MS;

  const records = new Map<string, DelegationRecord>();
  const launches = new Map<string, Promise<void>>();
  const launched = new Map<string, Promise<void>>();
  const sending = new Set<string>();
  const delivering = new Set<string>();
  const worked = new Set<string>();
  const recovering = new Set<string>();
  const held = new Map<string, "completed" | "failed" | "limit">();
  const finalizing = new Set<string>();
  const stops = new Map<string, Promise<void>>();
  const confirmedStops = new Map<string, number>();
  const confirmations = new Map<string, () => void>();
  const pending = new Set<Promise<unknown>>();
  const listeners = new Set<(value: DelegationRecord[]) => void>();
  const waits = new Map<string, Map<string, number>>();
  const wakeOff = new Set<string>();
  const workers = new Set<string>();
  const interrupted = new Set<string>();
  const submissions = new Map<string, number>();
  const wakeScheduled = new Set<string>();
  const leaseScheduled = new Set<string>();
  const waking = new Set<string>();
  const wakeAgain = new Set<string>();
  let disposed = false;
  let loaded: Promise<void> | undefined;
  let persistChain: Promise<void> = Promise.resolve();
  let wakeChoices: Promise<void> = Promise.resolve();

  const list = (): DelegationRecord[] =>
    [...records.values()].sort((left, right) => left.createdAt - right.createdAt);

  const publish = (): void => {
    if (listeners.size === 0) return;
    const current = list();
    for (const listener of [...listeners]) listener(current);
  };

  const track = (work: Promise<unknown>): void => {
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
  };

  const persist = (): Promise<void> => {
    const snapshot = serializeDelegationStore(records.values(), wakeOff, workers, interrupted);
    const write = persistChain.then(() => writeStore(DELEGATION_STORE_FILE, snapshot));
    persistChain = write.then(
      () => undefined,
      () => undefined,
    );
    track(persistChain);
    return write;
  };

  const save = (): void => {
    void persist().catch((error: unknown) => console.error("Delegations could not be saved", error));
  };

  const isWaiting = (conductorSessionId: string): boolean => {
    const active = waits.get(conductorSessionId);
    if (!active) return false;
    const at = now();
    for (const [waitId, until] of active) if (until <= at) active.delete(waitId);
    if (active.size === 0) waits.delete(conductorSessionId);
    return active.size > 0;
  };

  const conducts = (sessionId: string): boolean => {
    for (const record of records.values()) if (record.conductorSessionId === sessionId) return true;
    return false;
  };

  const markInterrupted = (sessionId: string): void => {
    if (interrupted.has(sessionId)) return;
    interrupted.add(sessionId);
    save();
  };

  const conductorStateOf = async (sessionId: string): Promise<DelegationConductorState> => {
    const submitted = submissions.get(sessionId);
    const state = await host.conductorState(sessionId);
    if (state.activity === "idle" && state.interrupted && submissions.get(sessionId) === submitted)
      markInterrupted(sessionId);
    return state;
  };

  const followConductor = (signal: DelegationSignal): void => {
    const sessionId = signal.sessionId;
    if (
      signal.type === "working" ||
      signal.type === "user_message" ||
      (signal.type === "turn" && signal.outcome !== "cancelled")
    ) {
      submissions.set(sessionId, (submissions.get(sessionId) ?? 0) + 1);
      if (interrupted.delete(sessionId)) save();
      return;
    }
    if (signal.type === "deleted") {
      if (interrupted.delete(sessionId)) save();
      return;
    }
    if (!conducts(sessionId)) return;
    if (signal.type === "turn") markInterrupted(sessionId);
    else if (signal.type === "idle" || signal.type === "conductor")
      track(
        conductorStateOf(sessionId).catch((error: unknown) =>
          console.error("The conductor's state could not be read", error),
        ),
      );
  };

  const mayWake = async (conductorSessionId: string): Promise<boolean> => {
    const closed = () =>
      disposed ||
      wakeOff.has(conductorSessionId) ||
      interrupted.has(conductorSessionId) ||
      isWaiting(conductorSessionId);
    if (closed()) return false;
    const state = await conductorStateOf(conductorSessionId);
    if (state.activity !== "idle" || state.interrupted) return false;
    if ((await host.inputState(conductorSessionId)) !== "empty") return false;
    return !closed();
  };

  const markWake = (ids: readonly string[], outcome: DelegationWakeOutcome): void => {
    for (const id of ids) {
      const record = records.get(id);
      if (record) records.set(id, markDelegationWake(record, outcome));
    }
  };

  const sendWake = async (conductorSessionId: string): Promise<void> => {
    if (wakeCandidates(records.values(), conductorSessionId).length === 0) return;
    if (!(await mayWake(conductorSessionId))) return;
    const claimed = wakeCandidates(records.values(), conductorSessionId).map((record) => record.id);
    if (claimed.length === 0) return;
    for (const id of claimed) records.set(id, { ...records.get(id)!, wake: "sending" });
    let outcome: DelegationWakeOutcome = "deferred";
    let targets: DelegationRecord[] = [];
    try {
      await persist();
      if (await mayWake(conductorSessionId)) {
        targets = claimed
          .map((id) => records.get(id))
          .filter((record): record is DelegationRecord => !!record && isDelegationUnreceived(record));
        const finished = wakeList(targets);
        if (finished) {
          const text = hostFormat("[Peacock] 맡긴 위임이 끝났습니다: {0}. wait 도구로 결과를 받으세요.", [finished]);
          try {
            outcome = await host.wake(conductorSessionId, text);
          } catch {
            outcome = "uncertain";
          }
        }
      }
    } finally {
      const sent = targets.map((record) => record.id);
      markWake(sent, outcome);
      markWake(
        claimed.filter((id) => !sent.includes(id)),
        "deferred",
      );
      await persist();
      publish();
    }
    if (outcome === "failed") scheduleWake(conductorSessionId);
  };

  const evaluateWake = async (conductorSessionId: string): Promise<void> => {
    if (waking.has(conductorSessionId)) {
      wakeAgain.add(conductorSessionId);
      return;
    }
    if (wakeCandidates(records.values(), conductorSessionId).length === 0) return;
    if (isWaiting(conductorSessionId)) {
      recheckAfterLease(conductorSessionId);
      return;
    }
    waking.add(conductorSessionId);
    try {
      await sendWake(conductorSessionId);
    } catch (error) {
      console.error("The conductor was not woken", error);
    } finally {
      waking.delete(conductorSessionId);
      if (wakeAgain.delete(conductorSessionId)) scheduleWake(conductorSessionId);
    }
  };

  const recheckAfterLease = (conductorSessionId: string): void => {
    if (disposed || leaseScheduled.has(conductorSessionId)) return;
    leaseScheduled.add(conductorSessionId);
    track(
      sleep(waitLeaseMs).then(() => {
        leaseScheduled.delete(conductorSessionId);
        return evaluateWake(conductorSessionId);
      }),
    );
  };

  const scheduleWake = (conductorSessionId: string): void => {
    if (disposed || wakeScheduled.has(conductorSessionId)) return;
    if (wakeCandidates(records.values(), conductorSessionId).length === 0) return;
    wakeScheduled.add(conductorSessionId);
    track(
      sleep(wakeDelayMs).then(() => {
        wakeScheduled.delete(conductorSessionId);
        return evaluateWake(conductorSessionId);
      }),
    );
  };

  const apply = (id: string, event: DelegationEvent): DelegationRecord | undefined => {
    const previous = records.get(id);
    if (!previous) return undefined;
    const next = applyDelegationEvent(previous, event, now());
    if (next === previous) return previous;
    records.set(id, next);
    save();
    publish();
    if (isDelegationSettled(next.state)) {
      held.delete(id);
      confirmations.get(id)?.();
      confirmations.delete(id);
      if (!isDelegationSettled(previous.state)) {
        scheduleWake(next.conductorSessionId);
        schedulePrune();
      }
    }
    return next;
  };

  const answerName = (id: string): string => `delegation-answer-${id}.md`;

  const discard = async (record: DelegationRecord): Promise<void> => {
    await deleteStore(answerName(record.id)).catch((error: unknown) =>
      console.error("Delegation answer could not be removed", error),
    );
    if (record.access === "write" && record.repository)
      await host
        .deleteSnapshot(record.repository, record.id)
        .catch((error: unknown) => console.error("Delegation snapshot could not be removed", error));
  };

  const prune = async (): Promise<void> => {
    const doomed = prunableDelegations([...records.values()]);
    if (doomed.length === 0) return;
    for (const { id } of doomed) {
      records.delete(id);
      launches.delete(id);
      launched.delete(id);
      sending.delete(id);
      worked.delete(id);
      held.delete(id);
      confirmedStops.delete(id);
    }
    await persist();
    publish();
    for (const record of doomed) await discard(record);
  };

  const schedulePrune = (): void => {
    track(
      Promise.resolve()
        .then(prune)
        .catch((error: unknown) => console.error("Old delegations could not be removed", error)),
    );
  };

  const workerOf = (sessionId: string): string | undefined => {
    for (const record of records.values()) if (record.sessionId === sessionId) return record.id;
    return undefined;
  };

  const isWorker = (sessionId: string): boolean => workers.has(sessionId) || workerOf(sessionId) !== undefined;

  const owned = (conductorSessionId: string, id: unknown): DelegationRecord => {
    const record = typeof id === "string" ? records.get(id) : undefined;
    if (!record || record.conductorSessionId !== conductorSessionId)
      throw new DelegationError("not_found", `이 지휘자의 위임이 아닙니다: ${String(id)}`);
    return record;
  };

  const terminateQuietly = async (sessionId: string): Promise<boolean> => {
    try {
      await host.terminate(sessionId);
      return true;
    } catch (error) {
      console.error("Delegated session could not be ended", error);
      return false;
    }
  };

  const confirmStop = (id: string): void => {
    apply(id, { type: "cancelled" });
  };

  const forceStop = async (id: string, sessionId: string, afterFailure = false): Promise<void> => {
    const confirmedBefore = confirmedStops.get(id) ?? 0;
    if (!(await terminateQuietly(sessionId))) {
      if ((confirmedStops.get(id) ?? 0) === confirmedBefore)
        apply(id, { type: "stop_unconfirmed", reason: UNCONFIRMED_STOP_REASON, afterFailure });
      return;
    }
    confirmedStops.set(id, (confirmedStops.get(id) ?? 0) + 1);
    apply(id, { type: "cancelled" });
    apply(id, { type: "stop_confirmed" });
  };

  const performStop = async (id: string): Promise<void> => {
    const confirmed = new Promise<"confirmed">((resolve) => {
      confirmations.set(id, () => resolve("confirmed"));
    });
    const deadline = sleep(DELEGATION_CANCEL_TIMEOUT_MS).then(() => "timeout" as const);
    const sessionId = records.get(id)?.sessionId;
    if (!sessionId) {
      const launch = launched.get(id);
      if (launch) await Promise.race([launch, confirmed, deadline]);
      apply(id, { type: "cancelled" });
      return;
    }
    if (finalizing.has(id) || held.has(id)) {
      apply(id, { type: "cancelled" });
      return;
    }
    if (delivering.has(id)) {
      await forceStop(id, sessionId);
      return;
    }
    const interrupted = host.interrupt(sessionId).then(
      (stopped) => (stopped ? ("confirmed" as const) : confirmed),
      () => confirmed,
    );
    const outcome = await Promise.race([interrupted, confirmed, deadline]);
    if (records.get(id)?.state !== "cancelling") return;
    if (outcome === "timeout") {
      const state = await host.inspect(sessionId).catch(() => undefined);
      if (state?.activity !== "exited" && state?.activity !== "missing") {
        await forceStop(id, sessionId);
        return;
      }
    }
    apply(id, { type: "cancelled" });
  };

  const stop = (id: string): Promise<void> => {
    const running = stops.get(id);
    if (running) return running;
    const work = performStop(id).finally(() => {
      stops.delete(id);
      confirmations.delete(id);
    });
    stops.set(id, work);
    track(work);
    return work;
  };

  const requestCancel = (id: string): Promise<void> => {
    const record = records.get(id);
    if (!record || isDelegationSettled(record.state)) return Promise.resolve();
    apply(id, { type: "cancel_requested" });
    return stop(id);
  };

  const readAnswer = async (id: string, sessionId: string): Promise<DelegationTurnAnswer> => {
    let latest: DelegationTurnAnswer = { text: "", closed: false, userMessages: 0 };
    let previous: string | undefined;
    let turns: number | undefined;
    for (const delay of ANSWER_DELAYS) {
      if (delay > 0) await sleep(delay);
      const record = records.get(id);
      if (!record || isDelegationSettled(record.state) || record.state === "cancelling") break;
      const items = await host.transcript(sessionId).catch(() => undefined);
      if (!items) continue;
      const seen = turnAnswer(items).userMessages;
      turns ??= Math.max(1, seen);
      const finished = throughUserMessage(items, turns);
      latest = turnAnswer(finished);
      if (record.userIntervened || seen > 1) latest = turnAnswer(finished, { earlierTurns: true });
      latest = { ...latest, userMessages: seen };
      if (latest.closed && latest.text && latest.text === previous) break;
      previous = latest.closed ? latest.text : undefined;
    }
    return latest.closed ? latest : { ...latest, text: "" };
  };

  const saveAnswer = async (id: string, answer: string): Promise<string | undefined> => {
    const name = answerName(id);
    try {
      await writeStore(name, answer);
      const directory = await dataDir();
      return directory ? `${directory.replace(/\/+$/u, "")}/${name}` : undefined;
    } catch (error) {
      console.error("Delegation answer could not be saved", error);
      return undefined;
    }
  };

  const finalize = async (id: string): Promise<void> => {
    const sessionId = records.get(id)?.sessionId;
    if (!sessionId || finalizing.has(id)) return;
    finalizing.add(id);
    try {
      const answer = await readAnswer(id, sessionId);
      const record = records.get(id);
      if (!record || isDelegationSettled(record.state) || record.state === "cancelling") return;
      if (answer.userMessages > 1) apply(id, { type: "user_message" });
      const cut = truncateAnswer(answer.text);
      const answerFile = cut.truncated ? await saveAnswer(id, answer.text) : undefined;
      let snapshot: string | undefined;
      let snapshotError: string | undefined;
      let changedFiles: string[] | undefined;
      if (record.access === "write" && record.workspace && answer.text.trim()) {
        try {
          snapshot = await host.snapshot(record.workspace, id);
        } catch (error) {
          snapshotError = messageOf(error);
        }
        if (record.baseCommit)
          changedFiles = await host
            .changedFiles(record.workspace, record.baseCommit, snapshot)
            .catch(() => undefined);
      }
      apply(id, {
        type: "answered",
        answer: cut.text,
        truncated: cut.truncated,
        ...(answerFile ? { answerFile } : {}),
        ...(changedFiles ? { changedFiles } : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(snapshotError ? { snapshotError } : {}),
      });
    } finally {
      finalizing.delete(id);
    }
  };

  const settleTurn = (id: string, outcome: "completed" | "failed" | "limit", detail?: string): void => {
    if (outcome === "completed") track(finalize(id));
    else if (outcome === "limit") apply(id, { type: "failed", reason: "limit_exceeded" });
    else apply(id, { type: "failed", reason: detail ? `turn_failed: ${detail}` : "turn_failed" });
  };

  const receive = (signal: DelegationSignal): void => {
    followConductor(signal);
    if (signal.type === "idle" || signal.type === "turn" || signal.type === "conductor")
      scheduleWake(signal.sessionId);
    if (signal.type === "deleted") {
      let marked = false;
      for (const record of records.values())
        if (record.conductorSessionId === signal.sessionId && !record.purge) {
          records.set(record.id, { ...record, purge: true });
          marked = true;
        }
      if (marked) {
        save();
        schedulePrune();
      }
    }
    if (signal.type === "deleted" || (signal.type === "exited" && !signal.resumable)) {
      for (const record of records.values()) {
        if (record.conductorSessionId !== signal.sessionId) continue;
        if (!isDelegationSettled(record.state)) track(requestCancel(record.id));
        else if (record.unconfirmed && record.sessionId) track(forceStop(record.id, record.sessionId));
      }
      if (signal.type === "deleted" && wakeOff.delete(signal.sessionId)) save();
      if (signal.type === "deleted" && host.revokeConductor)
        track(
          host
            .revokeConductor(signal.sessionId)
            .catch((error: unknown) => console.error("Delegation token could not be revoked", error)),
        );
    }
    const id = workerOf(signal.sessionId);
    const record = id ? records.get(id) : undefined;
    if (signal.type === "deleted" && workers.delete(signal.sessionId)) save();
    if (!id || !record) return;
    if (record.unconfirmed) {
      const over =
        signal.type === "turn" ||
        signal.type === "exited" ||
        signal.type === "deleted" ||
        (signal.type === "idle" && !delivering.has(id));
      if (over && apply(id, { type: "stop_confirmed" })) schedulePrune();
      return;
    }
    const cancelling = record.state === "cancelling";
    switch (signal.type) {
      case "user_message":
        apply(id, { type: "user_message" });
        return;
      case "working":
        worked.add(id);
        if (record.state === "needs_user") apply(id, { type: "resumed" });
        apply(id, { type: "working" });
        return;
      case "needs_user":
        apply(id, { type: "needs_user", summary: signal.summary || "일꾼이 승인이나 답을 기다립니다" });
        return;
      case "idle":
        if (cancelling && worked.has(id)) confirmStop(id);
        else if (record.state === "needs_user" && !record.stopped && !recovering.has(id)) apply(id, { type: "resumed" });
        return;
      case "turn":
        if (cancelling) {
          confirmStop(id);
          return;
        }
        if (!sending.has(id) || finalizing.has(id) || isDelegationSettled(record.state)) return;
        if (signal.outcome === "cancelled") {
          apply(id, { type: "user_message" });
          apply(id, { type: "needs_user", summary: STOPPED_BY_USER, stopped: true });
          return;
        }
        if (record.state === "starting" || record.resumeState === "starting") {
          if (!held.has(id)) held.set(id, signal.outcome);
          return;
        }
        settleTurn(id, signal.outcome, signal.detail);
        return;
      case "exited":
        if (cancelling) confirmStop(id);
        else if (!finalizing.has(id) && held.get(id) !== "completed")
          apply(id, {
            type: "failed",
            reason: signal.killed ? "process_killed" : `process_exited(${signal.exitCode ?? "?"})`,
          });
        return;
      case "deleted":
        if (cancelling) confirmStop(id);
        else apply(id, { type: "failed", reason: "session_deleted" });
        return;
      case "conductor":
        return;
    }
  };

  const recoverOne = async (id: string): Promise<void> => {
    const record = records.get(id);
    if (!record || isDelegationSettled(record.state)) return;
    if (!record.sessionId) {
      if (record.state === "cancelling") apply(id, { type: "cancelled" });
      else apply(id, { type: "unknown", reason: RESTART_REASON });
      return;
    }
    sending.add(id);
    recovering.add(id);
    const state = await host.inspect(record.sessionId).catch(
      (): DelegationSessionState => ({ activity: "missing" }),
    );
    recovering.delete(id);
    const current = records.get(id);
    if (!current || isDelegationSettled(current.state) || finalizing.has(id)) return;
    if (current.state === "cancelling") {
      if (state.activity === "working" || state.activity === "waiting") await stop(id);
      else apply(id, { type: "cancelled" });
      return;
    }
    if (state.activity === "missing") {
      apply(id, { type: "unknown", reason: RESTART_REASON });
      return;
    }
    if (state.turnCompleted) {
      apply(id, { type: "submitted" });
      await finalize(id);
      return;
    }
    const alive = state.activity !== "exited";
    const opening = current.state === "starting" || current.resumeState === "starting";
    if (opening && (state.unsent || state.activity === "idle" || state.activity === "waiting")) {
      const terminal = current.agent === "claude" || current.agent === "codex";
      const asks = current.sendStarted ? state.activity === "waiting" || current.state === "needs_user" : true;
      const summary = current.sendStarted
        ? `${UNCONFIRMED_SEND_REASON}. 다시 보내지 않았으니 일꾼 ${terminal ? "터미널" : "채팅"}에서 확인해 주세요`
        : terminal
          ? UNSENT_REASON
          : UNSENT_CHAT_REASON;
      if (alive && asks) {
        apply(id, { type: "submitted" });
        apply(id, { type: "needs_user", summary, stopped: true });
      } else apply(id, { type: "unknown", reason: current.sendStarted ? UNCONFIRMED_SEND_REASON : RESTART_REASON });
      return;
    }
    if (alive && current.state === "needs_user" && !state.running) {
      apply(id, { type: "submitted" });
      return;
    }
    if (state.activity === "working") {
      worked.add(id);
      apply(id, { type: "submitted" });
      apply(id, { type: "resumed" });
      apply(id, { type: "working" });
      return;
    }
    if (state.activity === "waiting") {
      apply(id, { type: "submitted" });
      apply(id, { type: "needs_user", summary: "일꾼이 승인이나 답을 기다립니다" });
      return;
    }
    apply(id, { type: "unknown", reason: RESTART_REASON });
  };

  const releaseIfStopped = async (id: string): Promise<void> => {
    const sessionId = records.get(id)?.sessionId;
    const state = sessionId
      ? await host.inspect(sessionId).catch((): DelegationSessionState => ({ activity: "missing" }))
      : undefined;
    if (state?.activity !== "working" && state?.activity !== "waiting") apply(id, { type: "stop_confirmed" });
  };

  const load = (): Promise<void> => {
    if (!loaded) {
      loaded = (async () => {
        const raw = await readStore(DELEGATION_STORE_FILE);
        if (raw !== null) {
          const parsed = parseDelegationStore(raw);
          if (parsed.corrupt || parsed.dropped > 0) await writeStore(DELEGATION_BACKUP_FILE, raw);
          for (const record of parsed.records)
            records.set(record.id, record.wake === "sending" ? markDelegationWake(record, "uncertain") : record);
          for (const sessionId of parsed.wakeOff) wakeOff.add(sessionId);
          for (const sessionId of parsed.workers) workers.add(sessionId);
          for (const sessionId of parsed.interrupted) interrupted.add(sessionId);
        }
        const unfinished = [...records.values()].filter((record) => !isDelegationSettled(record.state));
        for (const record of unfinished) track(recoverOne(record.id));
        for (const record of records.values()) if (record.unconfirmed) track(releaseIfStopped(record.id));
        for (const sessionId of new Set([...records.values()].map((record) => record.conductorSessionId)))
          scheduleWake(sessionId);
        schedulePrune();
        publish();
      })().catch((error: unknown) => {
        loaded = undefined;
        throw error;
      });
    }
    return loaded;
  };

  const unsubscribe = host.onSignal((signal) => {
    track(
      load()
        .then(() => receive(signal))
        .catch((error: unknown) => console.error("Delegation signal was not applied", error)),
    );
  });

  const abandoned = (id: string): boolean => {
    const state = records.get(id)?.state;
    return !state || state === "cancelling" || isDelegationSettled(state);
  };

  const launch = async (id: string, plan: LaunchPlan): Promise<void> => {
    let sent = false;
    try {
      const record = records.get(id)!;
      if (abandoned(id)) {
        confirmStop(id);
        return;
      }
      let workspace = plan.base?.workspace ?? plan.conductor.workspace;
      let worktree: ManagedWorktree | undefined;
      if (record.access === "write") {
        const created = await host.createWorktree({
          id,
          workspace: plan.conductor.workspace,
          ...(plan.base?.snapshot ? { baseRef: plan.base.snapshot } : {}),
        });
        worktree = created.worktree;
        workspace = created.worktree.path;
        apply(id, {
          type: "workspace",
          workspace,
          branch: created.worktree.branch,
          repository: created.worktree.sourceWorkspace,
          ...(created.baseCommit ? { baseCommit: created.baseCommit } : {}),
        });
      } else {
        apply(id, { type: "workspace", workspace });
      }
      await persistChain;
      plan.ready();
      if (abandoned(id)) {
        confirmStop(id);
        return;
      }
      const session = await host.createSession({
        delegationId: id,
        conductorSessionId: record.conductorSessionId,
        agent: record.agent,
        access: record.access,
        title: record.title,
        ...(record.model ? { model: record.model } : {}),
        workspace,
        ...(worktree ? { worktree } : {}),
        permission: delegationPermission(record.agent, record.access)!,
      });
      workers.add(session.sessionId);
      if (!apply(id, { type: "session", sessionId: session.sessionId })) save();
      await persistChain;
      if (!abandoned(id)) {
        records.set(id, { ...records.get(id)!, sendStarted: true });
        await persist();
      }
      if (abandoned(id)) {
        await terminateQuietly(session.sessionId);
        confirmStop(id);
        return;
      }
      sending.add(id);
      delivering.add(id);
      sent = true;
      const delivery = await host.sendFirstMessage(session.sessionId, plan.task);
      delivering.delete(id);
      if (typeof delivery === "object") {
        apply(id, { type: "failed", reason: `delivery_failed: ${delivery.detail}` });
        return;
      }
      const current = records.get(id);
      if (current?.state === "cancelling" || current?.state === "cancelled" || current?.unconfirmed) {
        await forceStop(id, session.sessionId);
        return;
      }
      const outcome = held.get(id);
      apply(id, { type: "submitted" });
      if (outcome) {
        held.delete(id);
        settleTurn(id, outcome);
      }
    } catch (error) {
      delivering.delete(id);
      apply(id, {
        type: "failed",
        reason: `${sent ? "delivery_failed" : "start_failed"}: ${messageOf(error)}`,
      });
      const failed = records.get(id);
      if (failed?.sessionId && (sent || failed.unconfirmed)) await forceStop(id, failed.sessionId, true);
    } finally {
      delivering.delete(id);
      plan.ready();
    }
  };

  const delegateResult = (record: DelegationRecord) => ({
    id: record.id,
    agent: record.agent,
    access: record.access,
    state: record.state,
    ...(record.workspace ? { workspace: record.workspace } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    note: [
      delegationNote({ ...record, notice: undefined }) ?? "턴을 끝내기 전에 wait로 결과를 받으세요",
      ...(record.notice ? [record.notice] : []),
      ...(record.agent === "codex" && record.access === "read" ? [DELEGATION_CODEX_RULES_NOTE] : []),
    ].join(". "),
    seq: record.seq,
  });

  const latest = (record: DelegationRecord): DelegationRecord =>
    records.get(record.id) ?? { ...record, state: "cancelled" };

  const answerDelegate = async (record: DelegationRecord) => {
    const ready = launches.get(record.id);
    if (ready) await Promise.race([ready, sleep(WORKSPACE_WAIT_MS)]);
    return delegateResult(latest(record));
  };

  const byRequest = (conductorSessionId: string, requestId: string): DelegationRecord | undefined =>
    [...records.values()].find(
      (record) => record.conductorSessionId === conductorSessionId && record.requestId === requestId,
    );

  const delegate = async (conductorSessionId: string, requestId: string, args: Record<string, unknown>) => {
    const repeated = byRequest(conductorSessionId, requestId);
    if (repeated) return answerDelegate(repeated);
    const { agent, access, task } = args;
    if (!isDelegationAgent(agent))
      throw new DelegationError(
        "unsupported_agent",
        `맡길 수 있는 에이전트는 ${DELEGATION_AGENTS.join(", ")}입니다`,
      );
    if (access !== "read" && access !== "write")
      throw new DelegationError("invalid_args", 'access는 "read"나 "write"여야 합니다');
    if (typeof task !== "string" || !task.trim()) throw new DelegationError("invalid_args", "task가 비어 있습니다");
    if (new TextEncoder().encode(task).length > DELEGATION_LIMITS.taskBytes)
      throw new DelegationError("too_large", `task는 ${DELEGATION_LIMITS.taskBytes}바이트를 넘을 수 없습니다`);
    const model = optionalText(args, "model");
    const baseId = optionalText(args, "base");
    const title = (optionalText(args, "title") ?? task.trim().split("\n")[0]!).slice(
      0,
      DELEGATION_LIMITS.titleLength,
    );
    if (model) {
      const fault = launchOptionsFault(agent, { model });
      if (fault) throw new DelegationError("invalid_args", fault);
    }
    if (isWorker(conductorSessionId))
      throw new DelegationError("depth_limit", "일꾼 세션은 다시 위임할 수 없습니다");
    const conductor = await host.conductor(conductorSessionId);
    if (!conductor) throw new DelegationError("unknown_session", "지휘자 세션을 찾지 못했습니다");
    if (conductor.planMode && access === "write")
      throw new DelegationError("plan_mode", "plan 모드의 지휘자는 write 위임을 할 수 없습니다");
    const option = (await host.agents()).find((candidate) => candidate.id === agent);
    if (!option?.available)
      throw new DelegationError("agent_unavailable", option?.reason ?? `${agent}를 지금 사용할 수 없습니다`);
    let base: DelegationRecord | undefined;
    if (baseId) {
      base = owned(conductorSessionId, baseId);
      if (!isDelegationSettled(base.state))
        throw new DelegationError("base_running", "base 위임이 아직 끝나지 않았습니다");
      if (!base.workspace) throw new DelegationError("base_unavailable", "base 위임에 작업 폴더가 없습니다");
      if (access === "write" && !base.snapshot)
        throw new DelegationError(
          "base_unavailable",
          `write의 base는 스냅샷이 있는 완료된 write 위임이어야 합니다${base.snapshotError ? `: ${base.snapshotError}` : ""}`,
        );
    }
    const notice = await host.notice?.(agent, access);
    const raced = byRequest(conductorSessionId, requestId);
    if (raced) return answerDelegate(raced);
    const limit = delegationLimitFault(records.values(), conductorSessionId);
    if (limit)
      throw new DelegationError(
        limit,
        limit === "conductor_limit"
          ? `동시에 맡길 수 있는 위임은 ${DELEGATION_LIMITS.perConductor}개입니다. wait로 끝나기를 기다리세요`
          : `앱 전체에서 진행 중인 위임이 ${DELEGATION_LIMITS.total}개입니다`,
      );
    const at = now();
    const record: DelegationRecord = {
      id: `dlg-${newId()}`,
      requestId,
      conductorSessionId,
      agent,
      access,
      title,
      ...(model ? { model } : {}),
      ...(baseId ? { base: baseId } : {}),
      ...(notice ? { notice } : {}),
      state: "starting",
      createdAt: at,
      updatedAt: at,
      activityAt: at,
      seq: 0,
      reportedSeq: 0,
    };
    records.set(record.id, record);
    let ready = (): void => undefined;
    launches.set(
      record.id,
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    try {
      await persist();
    } catch (error) {
      records.delete(record.id);
      launches.delete(record.id);
      ready();
      throw new DelegationError("storage_failed", `위임 기록을 저장하지 못했습니다: ${messageOf(error)}`, true);
    }
    publish();
    const work = launch(record.id, { conductor, ...(base ? { base } : {}), task, ready });
    launched.set(record.id, work);
    track(work);
    return answerDelegate(record);
  };

  const status = (conductorSessionId: string, requestId: string, args: Record<string, unknown>) => {
    const ids = args.ids;
    let candidates: DelegationRecord[];
    if (ids === undefined || ids === null || (Array.isArray(ids) && ids.length === 0)) {
      const own = list().filter(
        (record) => record.conductorSessionId === conductorSessionId,
      );
      const live = own.filter((record) => !isDelegationSettled(record.state));
      const unreported = own.filter(
        (record) => isDelegationSettled(record.state) && record.seq > record.reportedSeq,
      );
      const selected = new Set([...live, ...unreported.slice(0, Math.max(0, WAIT_ID_LIMIT - live.length))]);
      candidates = own.filter((record) => selected.has(record));
    } else {
      if (!Array.isArray(ids) || ids.length > WAIT_ID_LIMIT)
        throw new DelegationError("invalid_args", `ids는 ${WAIT_ID_LIMIT}개까지의 배열이어야 합니다`);
      candidates = [...new Set(ids)].map((id) => owned(conductorSessionId, id));
    }
    const ready =
      candidates.some((record) => record.seq > record.reportedSeq) ||
      candidates.every((record) => isDelegationSettled(record.state));
    const at = now();
    const waitId = typeof args.waitId === "string" && args.waitId ? args.waitId : requestId;
    const active = waits.get(conductorSessionId) ?? new Map<string, number>();
    waits.set(conductorSessionId, active.set(waitId, at + waitLeaseMs));
    return { ready, results: candidates.map((record): DelegationView => delegationView(record, at)) };
  };

  const report = (id: string, seq: number): boolean => {
    const record = records.get(id);
    if (!record) return false;
    const reportedSeq = Math.min(record.seq, Math.max(record.reportedSeq, seq));
    if (reportedSeq === record.reportedSeq) return false;
    records.set(id, { ...record, reportedSeq });
    return true;
  };

  const acknowledge = async (conductorSessionId: string, args: Record<string, unknown>) => {
    let changed = false;
    for (const [id, seq] of Object.entries(fields(args.seen))) {
      if (records.get(id)?.conductorSessionId !== conductorSessionId || typeof seq !== "number") continue;
      changed = report(id, seq) || changed;
    }
    if (typeof args.waitId === "string") waits.get(conductorSessionId)?.delete(args.waitId);
    if (changed) {
      await persist();
      publish();
    }
    scheduleWake(conductorSessionId);
    return {};
  };

  const cancel = async (conductorSessionId: string, args: Record<string, unknown>) => {
    const record = owned(conductorSessionId, args.id);
    if (!isDelegationSettled(record.state))
      await Promise.race([requestCancel(record.id), sleep(CANCEL_REPLY_MS)]);
    else if (record.unconfirmed && record.sessionId)
      await Promise.race([forceStop(record.id, record.sessionId), sleep(CANCEL_REPLY_MS)]);
    return delegationView(latest(record), now());
  };

  const dispatch = async (request: DelegationRequest): Promise<unknown> => {
    await load();
    const args = fields(request.args);
    switch (request.tool) {
      case "agents":
        return { agents: await host.agents() };
      case "delegate":
        return delegate(request.sessionId, request.requestId, args);
      case "status":
        return status(request.sessionId, request.requestId, args);
      case "ack":
        return acknowledge(request.sessionId, args);
      case "cancel":
        return cancel(request.sessionId, args);
      default:
        throw new DelegationError("unknown_tool", `알 수 없는 요청입니다: ${request.tool}`);
    }
  };

  return {
    start: () => load(),
    handle: async (request) => {
      try {
        return { result: await dispatch(request) };
      } catch (error) {
        if (error instanceof DelegationError)
          return { error: { code: error.code, message: error.message, retryable: error.retryable } };
        return { error: { code: "internal", message: messageOf(error), retryable: false } };
      }
    },
    list,
    unreceived: (conductorSessionId) => unreceivedDelegations(list(), conductorSessionId),
    isWorker,
    autoWake: (conductorSessionId) => !wakeOff.has(conductorSessionId),
    setAutoWake: (conductorSessionId, enabled) => {
      const choice = wakeChoices.then(async () => {
        await load();
        const wasOff = wakeOff.has(conductorSessionId);
        if (enabled) wakeOff.delete(conductorSessionId);
        else wakeOff.add(conductorSessionId);
        try {
          await persist();
        } catch (error) {
          if (wasOff) wakeOff.add(conductorSessionId);
          else wakeOff.delete(conductorSessionId);
          save();
          publish();
          throw error;
        }
        publish();
        if (enabled) scheduleWake(conductorSessionId);
      });
      wakeChoices = choice.then(
        () => undefined,
        () => undefined,
      );
      return choice;
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    idle: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    dispose: () => {
      disposed = true;
      unsubscribe();
      listeners.clear();
    },
  };
}

export interface DelegationChannelOptions {
  listenRequests?: (handler: (payload: unknown) => void) => Promise<() => void>;
  invokeNative?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export async function attachDelegationChannel(
  coordinator: DelegationCoordinator,
  options: DelegationChannelOptions = {},
): Promise<() => void> {
  const invokeNative = options.invokeNative ?? invoke;
  const listenRequests =
    options.listenRequests ??
    ((handler: (payload: unknown) => void) =>
      listen<unknown>(DELEGATION_REQUEST_EVENT, (event) => handler(event.payload)));
  const unlisten = await listenRequests((payload) => {
    const { channel, sessionId, requestId, tool, args } = fields(payload);
    if (
      typeof channel !== "number" ||
      typeof sessionId !== "string" ||
      typeof requestId !== "string" ||
      typeof tool !== "string"
    )
      return;
    void coordinator
      .handle({ sessionId, requestId, tool, args })
      .then((response) => invokeNative("delegate_reply", { channel, response }))
      .catch((error: unknown) => console.error("Delegation reply was not delivered", error));
  });
  try {
    await coordinator.start();
    await invokeNative("delegate_start");
  } catch (error) {
    unlisten();
    throw error;
  }
  return unlisten;
}
