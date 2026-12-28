import { useCallback, useRef } from "react";
import type { WorkerCleanupProgress } from "../../shared/agent-contract";
import type { AgentBackend } from "../backend/agent-backend";
import { t } from "../i18n";
import { humanErrorMessage } from "./format";
import { delegationBoardOf } from "./use-delegations";

export function useWorkerCleanup(
  backend: Pick<AgentBackend, "delegations">,
  forgetSessions: (sessionIds: ReadonlySet<string>) => void,
  setAppNotice: (message: string) => void,
  setAppError: (message: string) => void,
) {
  const removedByConductor = useRef(new Map<string, Set<string>>());

  const forgetDeletedSession = useCallback(
    (sessionId: string): void => {
      const cleaning = removedByConductor.current;
      const conductor =
        cleaning.size > 0
          ? delegationBoardOf(backend)?.list().find((record) => record.sessionId === sessionId)?.conductorSessionId
          : undefined;
      const removed = conductor === undefined ? undefined : cleaning.get(conductor);
      if (removed) removed.add(sessionId);
      else forgetSessions(new Set([sessionId]));
    },
    [backend, forgetSessions],
  );

  const reclaimWorkers = useCallback(
    async (conductorSessionId: string, onProgress?: WorkerCleanupProgress): Promise<void> => {
      const removed = new Set<string>();
      removedByConductor.current.set(conductorSessionId, removed);
      try {
        const summary = await delegationBoardOf(backend)?.reclaimWorkers?.(conductorSessionId, onProgress);
        if (!summary) return;
        if (summary.sessions === 0 && summary.kept > 0)
          setAppNotice(t`정리할 수 있는 워커가 없습니다. 확인이 필요한 워커 ${summary.kept}개는 남겨 두었습니다.`);
        else if (summary.sessions > 0 && summary.kept > 0)
          setAppNotice(t`워커 ${summary.sessions}개를 정리했고, 확인이 필요한 워커 ${summary.kept}개는 남겨 두었습니다.`);
        else if (summary.sessions > 0) setAppNotice(t`워커 ${summary.sessions}개를 정리했습니다.`);
      } catch (error) {
        setAppError(humanErrorMessage(error));
      } finally {
        removedByConductor.current.delete(conductorSessionId);
        if (removed.size > 0) forgetSessions(removed);
      }
    },
    [backend, forgetSessions, setAppNotice, setAppError],
  );

  return { forgetDeletedSession, reclaimWorkers };
}
