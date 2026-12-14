import { useCallback } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { AgentBackend } from "../backend/agent-backend";
import type { AgentSession } from "../backend/types";
import { worktreeRemovalMessage } from "./worktree-removal";

export function useSessionRemoval(
  backend: AgentBackend,
  removingSessionIds: RefObject<Set<string>>,
  sessions: AgentSession[],
  selectedId: string | null,
  forgetSession: (sessionId: string) => void,
  resolveSessionId: (sessionId: string) => Promise<string>,
  setSessions: Dispatch<SetStateAction<AgentSession[]>>,
  setSelectedId: Dispatch<SetStateAction<string | null>>,
  setAppError: (message: string) => void,
) {
  const confirmed = useCallback(
    async (sessionId: string, action: "delete" | "hide"): Promise<boolean> => {
      try {
        return await backend.confirmSessionRemoval(sessionId, action);
      } catch (error) {
        setAppError(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [backend, setAppError],
  );

  const hideSession = useCallback((sessionId: string): void => {
    const removed = sessions.find((candidate) => candidate.id === sessionId);
    removingSessionIds.current.add(sessionId);
    forgetSession(sessionId);
    void backend.hideSession(sessionId).catch((error: unknown) => {
      if (removed)
        setSessions((current) =>
          current.some((session) => session.id === removed.id)
            ? current
            : [removed, ...current],
        );
      setAppError(error instanceof Error ? error.message : String(error));
    }).finally(() => removingSessionIds.current.delete(sessionId));
  }, [backend, forgetSession, removingSessionIds, sessions]);

  const onHideSession = useCallback(
    (session: AgentSession) => {
      void confirmed(session.id, "hide").then((agreed) => {
        if (agreed) hideSession(session.id);
      });
    },
    [confirmed, hideSession],
  );

  const deleteSession = useCallback(async (sessionId: string): Promise<void> => {
    let backendId: string;
    try {
      backendId = await resolveSessionId(sessionId);
    } catch (error) {
      setAppError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!(await confirmed(backendId, "delete"))) return;
    const removed = sessions.find((session) => session.id === sessionId) ?? null;
    const selectionBefore = selectedId;
    const selectionAfter =
      selectionBefore === sessionId
        ? (sessions.find((session) => session.id !== sessionId)?.id ?? null)
        : selectionBefore;
    removingSessionIds.current.add(sessionId);
    forgetSession(sessionId);
    try {
      const result = await backend.deleteSession(backendId);
      const worktreeNotice = result?.worktree ? worktreeRemovalMessage(result.worktree) : undefined;
      if (worktreeNotice) setAppError(worktreeNotice);
    } catch (error) {
      if (removed) {
        setSessions((current) =>
          current.some((session) => session.id === removed.id)
            ? current
            : [removed, ...current],
        );
      }
      setSelectedId((current) =>
        current === selectionAfter ? selectionBefore : current,
      );
      setAppError(error instanceof Error ? error.message : String(error));
    } finally {
      removingSessionIds.current.delete(sessionId);
    }
  }, [backend, confirmed, forgetSession, removingSessionIds, resolveSessionId, selectedId, sessions, setAppError, setSelectedId, setSessions]);

  const onDeleteSession = useCallback((session: AgentSession) => {
    void deleteSession(session.id);
  }, [deleteSession]);

  return { onHideSession, onDeleteSession };
}
