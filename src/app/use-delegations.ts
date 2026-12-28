import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DelegationBoard } from "../../shared/agent-contract";
import { isDelegationUnreceived, type DelegationRecord } from "../../shared/delegation";
import type { AgentBackend } from "../backend/agent-backend";
import { t } from "../i18n";
import { humanErrorMessage } from "./format";

export interface SidebarDelegations {
  conductorOf: ReadonlyMap<string, string>;
  conductors: ReadonlySet<string>;
  unreceived: ReadonlyMap<string, number>;
  needsUserByConductor?: ReadonlyMap<string, number>;
  restingWorkers?: ReadonlySet<string>;
  cleanableByConductor?: ReadonlyMap<string, number>;
  autoWake(conductorSessionId: string): boolean;
  subscribe(listener: () => void): () => void;
  setAutoWake?(conductorSessionId: string, enabled: boolean): Promise<void>;
}

export function delegationBoardOf(backend: Pick<AgentBackend, "delegations">): DelegationBoard | undefined {
  const board: unknown = backend.delegations;
  return typeof board === "object" && board !== null ? (board as DelegationBoard) : undefined;
}

type DelegationSummary = Required<
  Pick<
    SidebarDelegations,
    | "conductorOf"
    | "conductors"
    | "unreceived"
    | "needsUserByConductor"
    | "restingWorkers"
    | "cleanableByConductor"
  >
>;

type WorkerRecord = DelegationRecord & { worktreeGone?: boolean; sessionGone?: boolean };

function isRestingWorker(record: WorkerRecord): boolean {
  if (record.state !== "completed" && record.state !== "cancelled") return false;
  if (record.unconfirmed || record.userIntervened) return false;
  if (record.state === "completed" && record.reportedSeq < record.seq) return false;
  return record.access === "read" || record.worktreeGone === true || record.changedFiles?.length === 0;
}

function isCleanableWorker(record: WorkerRecord): boolean {
  if (!record.sessionId || record.sessionGone || record.unconfirmed || record.userIntervened) return false;
  if (record.state === "completed") return record.reportedSeq >= record.seq;
  return record.state === "failed" || record.state === "cancelled";
}

function summarize(records: readonly DelegationRecord[]): DelegationSummary {
  const conductorOf = new Map<string, string>();
  const conductors = new Set<string>();
  const unreceived = new Map<string, number>();
  const needsUserByConductor = new Map<string, number>();
  const restingWorkers = new Set<string>();
  const busyWorkers = new Set<string>();
  const cleanable = new Map<string, string>();
  const uncleanable = new Set<string>();
  for (const record of records) {
    const conductor = record.conductorSessionId;
    conductors.add(conductor);
    if (isDelegationUnreceived(record)) unreceived.set(conductor, (unreceived.get(conductor) ?? 0) + 1);
    if (record.state === "needs_user")
      needsUserByConductor.set(conductor, (needsUserByConductor.get(conductor) ?? 0) + 1);
    const worker = record.sessionId;
    if (!worker || worker === conductor) continue;
    conductorOf.set(worker, conductor);
    if (isRestingWorker(record)) restingWorkers.add(worker);
    else busyWorkers.add(worker);
    if (isCleanableWorker(record)) cleanable.set(worker, conductor);
    else uncleanable.add(worker);
  }
  for (const worker of busyWorkers) restingWorkers.delete(worker);
  const cleanableByConductor = new Map<string, number>();
  for (const [worker, conductor] of cleanable) {
    if (uncleanable.has(worker)) continue;
    cleanableByConductor.set(conductor, (cleanableByConductor.get(conductor) ?? 0) + 1);
  }
  return {
    conductorOf,
    conductors,
    unreceived,
    needsUserByConductor,
    restingWorkers,
    cleanableByConductor,
  };
}

function keepMap<V>(current: ReadonlyMap<string, V>, next: ReadonlyMap<string, V>): ReadonlyMap<string, V> {
  const same = current.size === next.size && [...next].every(([key, value]) => current.get(key) === value);
  return same ? current : next;
}

function keepSet(current: ReadonlySet<string>, next: ReadonlySet<string>): ReadonlySet<string> {
  const same = current.size === next.size && [...next].every((key) => current.has(key));
  return same ? current : next;
}

function reconcile(current: DelegationSummary, next: DelegationSummary): DelegationSummary {
  const kept: DelegationSummary = {
    conductorOf: keepMap(current.conductorOf, next.conductorOf),
    conductors: keepSet(current.conductors, next.conductors),
    unreceived: keepMap(current.unreceived, next.unreceived),
    needsUserByConductor: keepMap(current.needsUserByConductor, next.needsUserByConductor),
    restingWorkers: keepSet(current.restingWorkers, next.restingWorkers),
    cleanableByConductor: keepMap(current.cleanableByConductor, next.cleanableByConductor),
  };
  const unchanged = (Object.keys(kept) as (keyof DelegationSummary)[]).every((key) => kept[key] === current[key]);
  return unchanged ? current : kept;
}

export function useDelegations(
  board: DelegationBoard | undefined,
  onError: (message: string) => void,
  { readOnly = false }: { readOnly?: boolean } = {},
): SidebarDelegations | undefined {
  const boardRef = useRef(board);
  const [summary, setSummary] = useState(() => summarize([]));

  useEffect(() => {
    boardRef.current = board;
    if (!board) return;
    const take = (records: DelegationRecord[]): void => {
      const next = summarize(records);
      setSummary((current) => reconcile(current, next));
    };
    const unsubscribe = board.onChanged(take);
    take(board.list());
    return unsubscribe;
  }, [board]);

  const autoWake = useCallback(
    (conductorSessionId: string): boolean => board?.autoWake(conductorSessionId) ?? true,
    [board],
  );
  const subscribe = useCallback(
    (listener: () => void): (() => void) => board?.onChanged(listener) ?? (() => undefined),
    [board],
  );
  const setAutoWake = useCallback(
    async (conductorSessionId: string, enabled: boolean): Promise<void> => {
      try {
        const current = boardRef.current;
        if (!current) throw new Error(t("연결이 끊겨 저장하지 못했습니다."));
        await current.setAutoWake(conductorSessionId, enabled);
      } catch (error) {
        onError(humanErrorMessage(error));
        throw error;
      }
    },
    [onError],
  );

  const available = board !== undefined;
  return useMemo(
    () =>
      available
        ? {
            conductorOf: summary.conductorOf,
            conductors: summary.conductors,
            unreceived: summary.unreceived,
            needsUserByConductor: summary.needsUserByConductor,
            restingWorkers: summary.restingWorkers,
            cleanableByConductor: summary.cleanableByConductor,
            autoWake,
            subscribe,
            ...(readOnly ? {} : { setAutoWake }),
          }
        : undefined,
    [available, summary, readOnly, autoWake, subscribe, setAutoWake],
  );
}
