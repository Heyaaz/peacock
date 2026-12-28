import { useEffect, useEffectEvent } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AgentBackend } from "../backend/agent-backend";
import type {
  AgentCommand,
  AgentConfigOption,
  AgentEvent,
  AgentSession,
  BackendConnection,
  TranscriptItem,
} from "../backend/types";
import type { MessageDeliveryTracker } from "../message-delivery";
import {
  discoveryRevisionIsFresh,
  selectionAfterFirstList,
  mergeDiscoveredSessions,
} from "../transcript-utils";
import { createBackendEventHandler } from "./backend-events";
import type { BackendEventContext } from "./backend-events";
import { releaseQueuedSession, subscribeComposerReleaseRetry } from "./composer";
import { humanErrorMessage } from "./format";
import type { ShellSendMessage } from "./shell-model";
import type { useTranscriptStore } from "./use-transcript-store";

type TranscriptStore = ReturnType<typeof useTranscriptStore>;

export interface SessionSyncContext {
  backend: AgentBackend;
  sessionsRef: MutableRefObject<AgentSession[]>;
  selectedIdRef: MutableRefObject<string | null>;
  sendMessageRef: MutableRefObject<ShellSendMessage | null>;
  messageDeliveryTrackerRef: MutableRefObject<MessageDeliveryTracker | null>;
  removingSessionIdsRef: MutableRefObject<Set<string>>;
  sessionLinkRef: MutableRefObject<{ listed: boolean; waiting?: string }>;
  setConnection: Dispatch<SetStateAction<BackendConnection>>;
  setSessions: Dispatch<SetStateAction<AgentSession[]>>;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  setTranscripts: Dispatch<SetStateAction<Record<string, TranscriptItem[]>>>;
  setCommands: Dispatch<SetStateAction<Record<string, AgentCommand[]>>>;
  setConfigOptions: Dispatch<SetStateAction<Record<string, AgentConfigOption[]>>>;
  setMessageDeliveryRevision: Dispatch<SetStateAction<number>>;
  setAppError: (message: string) => void;
  forgetSession: (sessionId: string) => void;
  openLinkedSession: (sessionId: string, known: readonly AgentSession[]) => void;
  transcriptsRef: TranscriptStore["transcriptsRef"];
  transcriptPageStatesRef: TranscriptStore["transcriptPageStatesRef"];
  transcriptRevisionsRef: TranscriptStore["transcriptRevisionsRef"];
  transcriptEventVersionsRef: TranscriptStore["transcriptEventVersionsRef"];
  tracksTranscriptSession: TranscriptStore["tracksTranscriptSession"];
  noteTranscriptEvent: TranscriptStore["noteTranscriptEvent"];
  updateRequestSummaries: TranscriptStore["updateRequestSummaries"];
  mergeLiveTranscriptItems: TranscriptStore["mergeLiveTranscriptItems"];
  refreshTranscriptPage: TranscriptStore["refreshTranscriptPage"];
  onTurnCompleted?: (sessionId: string) => void;
}

export function useSessionSync(context: SessionSyncContext): void {
  const {
    backend,
    sessionsRef,
    selectedIdRef,
    sendMessageRef,
    messageDeliveryTrackerRef,
    removingSessionIdsRef,
    sessionLinkRef,
    setConnection,
    setSessions,
    setSelectedId,
    setTranscripts,
    setCommands,
    setConfigOptions,
    setMessageDeliveryRevision,
    setAppError,
    forgetSession,
    openLinkedSession,
    transcriptsRef,
    transcriptPageStatesRef,
    transcriptRevisionsRef,
    transcriptEventVersionsRef,
    tracksTranscriptSession,
    noteTranscriptEvent,
    updateRequestSummaries,
    mergeLiveTranscriptItems,
    refreshTranscriptPage,
    onTurnCompleted,
  } = context;
  const onBackendEvent = useEffectEvent(
    (
      event: AgentEvent,
      local: Pick<BackendEventContext, "observeSessionRun" | "refreshTranscript">,
    ): void =>
      createBackendEventHandler({
        setConnection,
        setSessions,
        setTranscripts,
        setCommands,
        setConfigOptions,
        setMessageDeliveryRevision,
        messageDeliveryTrackerRef,
        transcriptsRef,
        transcriptPageStatesRef,
        transcriptRevisionsRef,
        selectedIdRef,
        forgetSession,
        tracksTranscriptSession,
        noteTranscriptEvent,
        updateRequestSummaries,
        mergeLiveTranscriptItems,
        onTurnCompleted,
        ...local,
      })(event),
  );
  const openListedSession = useEffectEvent(
    (sessionId: string, known: readonly AgentSession[]): void =>
      openLinkedSession(sessionId, known),
  );
  const readTranscriptTail = useEffectEvent(
    (id: string): Promise<void> => refreshTranscriptPage(id),
  );

  useEffect(() => {
    let active = true;
    void backend.getConnection().then((currentConnection) => {
      if (active) setConnection(currentConnection);
    });
    const runStates = new Map<string, AgentSession["status"]>();
    const observedRevisions = new Map<string, number>();
    const releaseSessionQueue = (sessionId: string): void => {
      const selectedAtRelease = selectedIdRef.current;
      void releaseQueuedSession(sessionId, async (request) => {
        await sendMessageRef.current!(sessionId, {
          text: request.text,
          images: request.images,
          files: request.files,
        }, { quiet: true });
      }, () => selectedIdRef.current === selectedAtRelease)
        .catch((error: unknown) => setAppError(humanErrorMessage(error)));
    };
    const observeSessionRun = (session: AgentSession): void => {
      if (
        !discoveryRevisionIsFresh(
          observedRevisions.get(session.id),
          session.runRevision,
        )
      )
        return;
      observedRevisions.set(session.id, session.runRevision ?? 0);
      const previous = runStates.get(session.id);
      runStates.set(session.id, session.status);
      if (previous !== "running" || session.status !== "idle") return;
      releaseSessionQueue(session.id);
    };
    const unsubscribeReleaseRetry = subscribeComposerReleaseRetry((sessionId) => {
      if (runStates.get(sessionId) === "idle") releaseSessionQueue(sessionId);
    });

    let listing = false;
    let listedOnce = false;
    let listAgain = false;
    const loadSessions = (initial: boolean): void => {
      if (listing || !active) return;
      listing = true;
      let failed = false;
      const listedSince = Date.now();
      let listed: readonly AgentSession[] = [];
      void backend
        .listSessions()
        .then((loadedSessions) => {
          if (!active) return;
          listedOnce = true;
          listed = loadedSessions.filter(
            (session) => !removingSessionIdsRef.current.has(session.id),
          );
          for (const session of listed) observeSessionRun(session);
          setSessions((current) =>
            mergeDiscoveredSessions(current, listed, selectedIdRef.current, listedSince),
          );
          if (initial)
            setSelectedId((selected) =>
              selectionAfterFirstList(listed, selected, sessionsRef.current),
            );
        })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          listing = false;
          if (initial && active) openWaitingLink(listed);
          const again = listAgain && failed;
          listAgain = false;
          if (again) loadSessions(!listedOnce);
        });
    };
    const openWaitingLink = (listed: readonly AgentSession[]): void => {
      const link = sessionLinkRef.current;
      link.listed = true;
      if (link.waiting === undefined) return;
      const sessionId = link.waiting;
      link.waiting = undefined;
      openListedSession(sessionId, [...sessionsRef.current, ...listed]);
    };
    let reachable = false;
    const unsubscribeAccess = backend.remoteAccess?.subscribe((status) => {
      const next = status.state === "connected";
      const became = next && !reachable;
      reachable = next;
      if (!became) return;
      if (listing) listAgain = true;
      else loadSessions(!listedOnce);
    });
    const refreshingTranscripts = new Set<string>();
    const queuedTranscriptRefreshes = new Set<string>();
    const refreshTranscript = (id: string): void => {
      if (!active || !transcriptsRef.current[id]) return;
      if (refreshingTranscripts.has(id)) {
        queuedTranscriptRefreshes.add(id);
        return;
      }
      refreshingTranscripts.add(id);
      const startedAtVersion = transcriptEventVersionsRef.current.get(id) ?? 0;
      void readTranscriptTail(id)
        .catch(() => undefined)
        .finally(() => {
          refreshingTranscripts.delete(id);
          const changedDuringRead =
            (transcriptEventVersionsRef.current.get(id) ?? 0) !== startedAtVersion;
          if (
            active &&
            (queuedTranscriptRefreshes.delete(id) || changedDuringRead)
          )
            window.setTimeout(() => refreshTranscript(id), 200);
        });
    };
    const refreshSelectedTranscript = (): void => {
      const id = selectedIdRef.current;
      if (id) refreshTranscript(id);
    };
    const refreshVisibleState = (): void => {
      loadSessions(false);
      refreshSelectedTranscript();
    };
    loadSessions(true);
    const discoveryTimer = window.setInterval(() => {
      if (document.hidden) return;
      refreshVisibleState();
    }, 15_000);
    const transcriptTimer = window.setInterval(() => {
      if (!document.hidden) refreshSelectedTranscript();
    }, 5_000);
    const refreshOnFocus = (): void => refreshVisibleState();
    window.addEventListener("focus", refreshOnFocus);
    const refreshOnVisible = (): void => {
      if (!document.hidden) refreshVisibleState();
    };
    document.addEventListener("visibilitychange", refreshOnVisible);

    const unsubscribe = backend.subscribe((event) =>
      onBackendEvent(event, { observeSessionRun, refreshTranscript }),
    );

    return () => {
      active = false;
      window.clearInterval(discoveryTimer);
      window.clearInterval(transcriptTimer);
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnVisible);
      unsubscribeReleaseRetry();
      unsubscribeAccess?.();
      unsubscribe();
    };
  }, [backend]);
}
