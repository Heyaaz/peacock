import { useCallback } from "react";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import type { MutableRefObject } from "react";
import type { AgentSession } from "../backend/types";
import type { NewSessionInput } from "./dialogs";
import { directoryName } from "./format";

/** A new session like `session` in `workspace`: an RPC chat starts another of its agent's, anything else GJC. */
export function newSessionLike(session: AgentSession | null, workspace: string): NewSessionInput {
  if (session?.runtime === "omp-rpc")
    return { title: directoryName(workspace), workspace, kind: "terminal", agentKind: "omp", surface: "chat" };
  if (session?.runtime === "antigravity-acp")
    return { title: directoryName(workspace), workspace, kind: "terminal", agentKind: "antigravity", surface: "chat" };
  return { title: DEFAULT_SESSION_TITLE, workspace };
}

export interface ComposerActions {
  cancelRun: (sessionId: string) => Promise<void>;
  flushQueuedNow: (sessionId: string) => Promise<void>;
  compactSession: (sessionId: string) => Promise<void>;
  createSession: (input: NewSessionInput) => void | Promise<void>;
  setSessionConfig: (
    sessionId: string,
    configId: string,
    value: string,
  ) => Promise<void>;
  cycleThinking: (sessionId: string) => Promise<void>;
  session: AgentSession | null;
}

export function useComposerCallbacks(
  composerActionsRef: MutableRefObject<ComposerActions>,
) {
  const onComposerCancel = useCallback(() => {
    const session = composerActionsRef.current.session;
    if (!session) return Promise.resolve();
    return composerActionsRef.current.cancelRun(session.id);
  }, []);
  const onComposerFlushQueued = useCallback(() => {
    const session = composerActionsRef.current.session;
    if (!session) return Promise.resolve();
    return composerActionsRef.current.flushQueuedNow(session.id);
  }, []);
  const onComposerCompact = useCallback(() => {
    const session = composerActionsRef.current.session;
    if (!session) return;
    void composerActionsRef.current.compactSession(session.id);
  }, []);
  const onComposerNewSession = useCallback(() => {
    const session = composerActionsRef.current.session;
    if (!session) return;
    composerActionsRef.current.createSession(newSessionLike(session, session.workspace));
  }, []);
  const onComposerWorkspaceChange = useCallback((workspace: string) => {
    composerActionsRef.current.createSession(newSessionLike(composerActionsRef.current.session, workspace));
  }, []);
  const onComposerConfigChange = useCallback((configId: string, value: string) => {
    const session = composerActionsRef.current.session;
    if (!session) return;
    void composerActionsRef.current.setSessionConfig(session.id, configId, value);
  }, []);
  const onComposerCycleThinking = useCallback(() => {
    const session = composerActionsRef.current.session;
    if (!session) return;
    void composerActionsRef.current.cycleThinking(session.id);
  }, []);

  return {
    onComposerCancel,
    onComposerFlushQueued,
    onComposerCompact,
    onComposerNewSession,
    onComposerWorkspaceChange,
    onComposerConfigChange,
    onComposerCycleThinking,
  };
}
