import { useCallback } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AgentSession, TranscriptItem } from "../backend/types";
import type { NewSessionChoice } from "../../shared/agent-contract";
import { agentCatalogEntry, sessionRuntimeFor } from "../../shared/agent-catalog";
import type { AgentBackend } from "../backend/agent-backend";
import type { NewSessionPrefill } from "../../shared/settings-ipc";
import { cacheTranscript } from "../transcript-utils";
import { prefillComposerDraft } from "./composer";
import type { NewSessionInput } from "./dialogs";
import { t } from "../i18n";
import { directoryName, humanErrorMessage } from "./format";
import { worktreeSetupMessage } from "./worktree-setup";

export function useCreateSession(
  backend: AgentBackend,
  pendingSessions: MutableRefObject<Map<string, Promise<AgentSession>>>,
  setAppError: (message: string) => void,
  setNewSessionRequest: Dispatch<
    SetStateAction<{ prefill?: NewSessionPrefill; serial: number } | null>
  >,
  setSessions: Dispatch<SetStateAction<AgentSession[]>>,
  setSelectedId: Dispatch<SetStateAction<string | null>>,
  setTranscripts: Dispatch<SetStateAction<Record<string, TranscriptItem[]>>>,
  onTerminalCreated?: (session: AgentSession, choice: NewSessionChoice) => void,
  rememberChoice?: (choice: NewSessionChoice) => void,
) {
  const createSession = useCallback(
    (input: NewSessionInput): void | Promise<void> => {
      if (input.kind === "terminal") {
        setAppError("");
        const agentKind = input.agentKind ?? "shell";
        const choice: NewSessionChoice = { agentKind, surface: input.surface ?? agentCatalogEntry(agentKind).defaultSurface };
        const runtime = sessionRuntimeFor(agentKind, choice.surface);
        const worktree = input.isolation === "worktree";
        const request = {
          runtime,
          title: input.title,
          workspace: input.workspace,
          isolation: worktree ? ("worktree" as const) : ("workspace" as const),
          ...(worktree && input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
          ...(input.agentKind ? { agentKind: input.agentKind } : {}),
          ...(input.launch ? { launch: input.launch } : {}),
          ...(input.orchestrator ? { orchestrator: true } : {}),
          surface: choice.surface,
        };
        if (!worktree)
          return backend
            .createSession(request)
            .then((session) => {
              onTerminalCreated?.(session, choice);
              if (input.remember) rememberChoice?.(choice);
              setSessions((current) => [
                session,
                ...current.filter((item) => item.id !== session.id),
              ]);
              setSelectedId(session.id);
              setNewSessionRequest(null);
            })
            .catch((error: unknown) => {
              throw new Error(humanErrorMessage(error));
            });
        const draftId = `draft-${crypto.randomUUID()}`;
        const draft: AgentSession = {
          id: draftId,
          title: input.title,
          subtitle: `${directoryName(input.workspace)} · ${t("worktree 준비 중…")}`,
          workspace: input.workspace,
          runtime: "gjc",
          agentKind,
          status: "starting",
          updatedAt: "now",
          updatedAtMs: Date.now(),
          pinned: false,
          unread: false,
          accent: "#ff8a34",
          ownership: "gajae",
          attachment: "attached",
        };
        setSessions((current) => [draft, ...current]);
        setSelectedId(draftId);
        setTranscripts((current) => cacheTranscript(current, draftId, []));
        setNewSessionRequest(null);
        const creation = backend.createSession(request);
        pendingSessions.current.set(draftId, creation);
        void creation
          .then((session) => {
            onTerminalCreated?.(session, choice);
            if (input.remember) rememberChoice?.(choice);
            setSessions((current) => [
              session,
              ...current.filter((item) => item.id !== draftId && item.id !== session.id),
            ]);
            setSelectedId((current) => (current === draftId ? session.id : current));
            setTranscripts((current) => {
              const next = { ...current };
              delete next[draftId];
              return next;
            });
            if (session.worktreeSetup) setAppError(worktreeSetupMessage(session.worktreeSetup));
          })
          .catch((error: unknown) => {
            setSessions((current) =>
              current.map((session) => (session.id === draftId ? { ...session, status: "failed" } : session)),
            );
            setAppError(humanErrorMessage(error));
          });
        return;
      }
      if (input.remember) rememberChoice?.({ agentKind: "gjc", surface: "chat" });
      const draftId = `draft-${crypto.randomUUID()}`;
      const draft: AgentSession = {
        id: draftId,
        title: input.title,
        subtitle: directoryName(input.workspace),
        workspace: input.workspace,
        runtime: "gjc",
        agentKind: "gjc",
        status: "starting",
        updatedAt: "now",
        updatedAtMs: Date.now(),
        pinned: false,
        unread: false,
        accent: "#ff8a34",
        ownership: "gajae",
        attachment: "attached",
      };
      setSessions((current) => [draft, ...current]);
      setSelectedId(draftId);
      setTranscripts((current) => cacheTranscript(current, draftId, []));
      setNewSessionRequest(null);
      setAppError("");

      const creation = backend.createSession({
        runtime: "gjc",
        agentKind: "gjc",
        title: input.title,
        workspace: input.workspace,
        isolation: input.isolation ?? "workspace",
        worktreeBranch: input.worktreeBranch,
        ...(input.worktreeBranchExisting ? { worktreeBranchExisting: true } : {}),
        ...(input.worktreePull ? { worktreePull: input.worktreePull } : {}),
        ...(input.workLink ? { workLink: input.workLink } : {}),
        ...(input.orchestrator ? { orchestrator: true } : {}),
      });
      pendingSessions.current.set(draftId, creation);
      void creation
        .then((session) => {
          if (input.initialPrompt || input.initialImages)
            prefillComposerDraft(
              session.id,
              input.initialPrompt ?? "",
              input.initialImages,
            );
          setSessions((current) => [
            session,
            ...current.filter(
              (item) => item.id !== draftId && item.id !== session.id,
            ),
          ]);
          setSelectedId((current) =>
            current === draftId ? session.id : current,
          );
          setTranscripts((current) => {
            const next = { ...current };
            const items = current[session.id] ?? current[draftId] ?? [];
            delete next[draftId];
            return cacheTranscript(next, session.id, items);
          });
          if (session.worktreeSetup) setAppError(worktreeSetupMessage(session.worktreeSetup));
        })
        .catch((error) => {
          setSessions((current) =>
            current.map((session) =>
              session.id === draftId
                ? { ...session, status: "failed" }
                : session,
            ),
          );
          setAppError(humanErrorMessage(error));
        });
    },
    [backend],
  );

  return createSession;
}
