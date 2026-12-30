import type { AgentSession, DelegationBoard } from "./agent-contract.js";
import { DELEGATION_LIMITS, DELEGATION_STATES, isDelegationAgent, type DelegationRecord } from "./delegation.js";

export interface RemoteDelegationSnapshot {
  records: DelegationRecord[];
  autoWakeOff: string[];
}

export interface RemoteDelegationsEvent {
  type: "delegations.updated";
  delegations: RemoteDelegationSnapshot;
}

export function toRemoteDelegation(record: DelegationRecord): DelegationRecord {
  return {
    id: record.id,
    requestId: record.id,
    conductorSessionId: record.conductorSessionId,
    agent: record.agent,
    access: record.access,
    title: record.title,
    state: record.state,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    activityAt: record.activityAt,
    seq: record.seq,
    reportedSeq: record.reportedSeq,
    ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
    ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
    ...(record.userIntervened ? { userIntervened: true } : {}),
    ...(record.userCancelled ? { userCancelled: true } : {}),
    ...remoteAttention(record.state, record.attention),
  };
}

function remoteAttention(state: DelegationRecord["state"], attention: unknown): Pick<DelegationRecord, "attention"> {
  return state === "needs_user" && typeof attention === "string" && attention
    ? { attention: attention.slice(0, DELEGATION_LIMITS.attentionLength) }
    : {};
}

export function remoteDelegationSnapshot(
  board: DelegationBoard,
  sessions: readonly AgentSession[],
  hidden: (sessionId: string) => boolean,
): RemoteDelegationSnapshot {
  const records = board
    .list()
    .filter(
      (record) => !hidden(record.conductorSessionId) && (record.sessionId === undefined || !hidden(record.sessionId)),
    )
    .map(toRemoteDelegation);
  const conductors = new Set(records.map((record) => record.conductorSessionId));
  for (const session of sessions) {
    if (session.orchestrator === true && !hidden(session.id)) conductors.add(session.id);
  }
  return { records, autoWakeOff: [...conductors].filter((id) => !board.autoWake(id)).sort() };
}

export function remoteDelegationSignature(snapshot: RemoteDelegationSnapshot): string {
  return JSON.stringify([
    snapshot.records.map(({ updatedAt: _updatedAt, activityAt: _activityAt, ...record }) => record),
    snapshot.autoWakeOff,
  ]);
}

const NUMBERS = ["createdAt", "updatedAt", "activityAt", "seq", "reportedSeq"] as const;
const TEXTS = ["id", "requestId", "conductorSessionId", "title"] as const;

function isRemoteRecord(value: unknown): value is DelegationRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    TEXTS.every((key) => typeof row[key] === "string") &&
    NUMBERS.every((key) => typeof row[key] === "number") &&
    isDelegationAgent(row.agent) &&
    (row.access === "read" || row.access === "write") &&
    (DELEGATION_STATES as readonly unknown[]).includes(row.state) &&
    (row.sessionId === undefined || typeof row.sessionId === "string")
  );
}

function withRemoteAttention({ attention, ...record }: DelegationRecord): DelegationRecord {
  return { ...record, ...remoteAttention(record.state, attention) };
}

export function parseRemoteDelegations(value: unknown): RemoteDelegationSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { records, autoWakeOff } = value as { records?: unknown; autoWakeOff?: unknown };
  if (!Array.isArray(records) || !Array.isArray(autoWakeOff)) return undefined;
  return {
    records: records.filter(isRemoteRecord).map(withRemoteAttention),
    autoWakeOff: autoWakeOff.filter((id): id is string => typeof id === "string"),
  };
}
