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
  autoWake(conductorSessionId: string): boolean;
  subscribe(listener: () => void): () => void;
  setAutoWake?(conductorSessionId: string, enabled: boolean): Promise<void>;
}

export function delegationBoardOf(backend: Pick<AgentBackend, "delegations">): DelegationBoard | undefined {
  const board: unknown = backend.delegations;
  return typeof board === "object" && board !== null ? (board as DelegationBoard) : undefined;
}

interface DelegationSummary extends Pick<SidebarDelegations, "conductorOf" | "conductors" | "unreceived"> {
  signature: string;
}

function summarize(records: readonly DelegationRecord[]): DelegationSummary {
  const conductorOf = new Map<string, string>();
  const conductors = new Set<string>();
  const unreceived = new Map<string, number>();
  for (const record of records) {
    const conductor = record.conductorSessionId;
    conductors.add(conductor);
    if (record.sessionId && record.sessionId !== conductor) conductorOf.set(record.sessionId, conductor);
    if (isDelegationUnreceived(record)) unreceived.set(conductor, (unreceived.get(conductor) ?? 0) + 1);
  }
  return {
    signature: JSON.stringify([[...conductorOf], [...conductors], [...unreceived]]),
    conductorOf,
    conductors,
    unreceived,
  };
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
      setSummary((current) => (current.signature === next.signature ? current : next));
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
            autoWake,
            subscribe,
            ...(readOnly ? {} : { setAutoWake }),
          }
        : undefined,
    [available, summary, readOnly, autoWake, subscribe, setAutoWake],
  );
}
