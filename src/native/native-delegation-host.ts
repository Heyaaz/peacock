import { invoke } from "@tauri-apps/api/core";
import type { AgentPreferencesMap, AgentSession, GjcDesktopBridge, SessionStatus, TranscriptItem } from "../../shared/agent-contract";
import {
  DELEGATION_AGENTS,
  DELEGATION_AGY_AUTO_NOTE,
  DELEGATION_AGY_AUTO_READ_NOTE,
  delegatedLaunch,
  turnAnswer,
  type DelegationAgent,
  type DelegationWakeOutcome,
} from "../../shared/delegation";
import { draftSaver, readStoredDraft } from "../composer-draft-store";
import { registerAcpDelegationPort, type AcpMcpServer, type AcpTurnReport } from "./acp-delegation";
import {
  createNativeDelegationGit,
  signalsOfAgentEvent,
  type DelegationGit,
  type DelegationHost,
  type DelegationInputState,
  type DelegationSessionRequest,
  type DelegationSessionState,
  type DelegationSignal,
} from "./native-delegation";
import { verifyDelegationWorktree, type WorktreeProof } from "./native-delegation-reclaim";
import { delegationWorktreeRemains, nativeGit, type NativeGitRunner, type SessionWorktreeRemoval } from "./native-session-worktree";
import type { AcpAvailability } from "./tauri-acp-process";
import { isAntigravityAcpSessionId, isGjcAcpSessionId } from "./tauri-acp-store";

export type DelegationBridge = Pick<
  GjcDesktopBridge,
  "listSessions" | "createSession" | "sendMessage" | "cancelRun" | "getTranscript" | "onEvent"
> & {
  stopSessionProcess?(sessionId: string): Promise<boolean>;
  deleteSession?(sessionId: string): Promise<unknown>;
};

export interface DelegationAdapter {
  reportsTurns?: boolean;
  owns(sessionId: string): boolean;
  available(agent: DelegationAgent): Promise<{ available: boolean; reason?: string }>;
  createSession(request: DelegationSessionRequest): Promise<{ sessionId: string }>;
  interrupt(sessionId: string): Promise<boolean>;
  terminate(sessionId: string): Promise<void>;
  release?(sessionId: string): Promise<boolean>;
  missing?(sessionId: string): Promise<boolean>;
  inspect(sessionId: string, session: AgentSession | undefined): Promise<DelegationSessionState>;
  planMode?(session: AgentSession): boolean;
  interrupted(sessionId: string): boolean;
  turnOpen?(sessionId: string): boolean;
  inputState(sessionId: string): Promise<DelegationInputState>;
  wake(sessionId: string, text: string): Promise<DelegationWakeOutcome>;
  onSignal(listener: (signal: DelegationSignal) => void): () => void;
}

const STOP_CONFIRM_MS = 4_000;
const UNCONFIRMED_STOP = "중단을 확인하지 못했습니다";

export interface NativeDelegationHostOptions {
  bridge: DelegationBridge;
  terminal?: DelegationAdapter;
  omp?: DelegationAdapter;
  git?: DelegationGit;
  agentPreferences?: () => Promise<AgentPreferencesMap | undefined>;
  invokeNative?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  detectAntigravity?: () => Promise<AcpAvailability>;
  composerInput?: (sessionId: string) => DelegationInputState;
  draftChanges?: (listener: (sessionId: string) => void) => () => void;
  stopConfirmMs?: number;
  viewedSession?: () => string | null;
  worktrees?: Pick<SessionWorktreeRemoval, "assessFor" | "preset" | "run"> &
    Partial<Pick<SessionWorktreeRemoval, "assessDelegation">>;
  gitRunner?: NativeGitRunner;
  turnSnapshotTree?: (workspace: string) => Promise<string | undefined>;
  confirmCleanup?: (summary: { sessions: number; worktrees: number; kept: number }) => Promise<boolean>;
}

export interface NativeDelegationHost extends DelegationHost {
  dispose(): void;
}

function activityOf(status: SessionStatus): "working" | "waiting" | "idle" {
  if (status === "starting" || status === "running") return "working";
  return status === "waiting" ? "waiting" : "idle";
}

export function inspectDelegationRow(session: AgentSession | undefined, turnCompleted: boolean): DelegationSessionState {
  if (!session) return { activity: "missing" };
  const activity = activityOf(session.status);
  return activity === "idle" && turnCompleted ? { activity, turnCompleted } : { activity };
}

export async function inspectRestoredRow(
  session: AgentSession | undefined,
  outcome: () => string | undefined,
  transcript: () => Promise<TranscriptItem[]>,
): Promise<DelegationSessionState> {
  const held = outcome();
  if (held !== undefined || !session || activityOf(session.status) !== "idle")
    return inspectDelegationRow(session, held === "completed");
  const found = turnAnswer(await transcript().catch(() => []));
  const later = outcome();
  const restored = found.closed && found.text.trim().length > 0 && found.userMessages >= 1;
  return inspectDelegationRow(session, later === undefined ? restored : later === "completed");
}

export function acpTurnAnswer(report: AcpTurnReport): string | undefined {
  return ("answer" in report ? report.answer?.trim() : undefined) || undefined;
}

export function composerInputState(sessionId: string): DelegationInputState {
  try {
    if (!window.localStorage || draftSaver.hasPending(sessionId)) return "unknown";
  } catch {
    return "unknown";
  }
  return readStoredDraft(sessionId) ? "draft" : "empty";
}

export function signalOfAcpTurn(report: AcpTurnReport): DelegationSignal {
  const { sessionId, outcome, detail } = report;
  switch (outcome) {
    case "completed": {
      const answer = acpTurnAnswer(report);
      return { type: "turn", sessionId, outcome, ...(answer ? { answer } : {}) };
    }
    case "cancelled":
      return { type: "turn", sessionId, outcome };
    case "max_tokens":
    case "max_turn_requests":
      return { type: "turn", sessionId, outcome: "limit" };
    case "refusal":
      return { type: "turn", sessionId, outcome: "failed", detail: outcome };
    case "failed":
      return { type: "turn", sessionId, outcome, ...(detail ? { detail } : {}) };
    case "exited":
      return { type: "exited", sessionId, exitCode: report.exitCode, resumable: true };
  }
}

function issuedServer(value: unknown): AcpMcpServer {
  const issued = (value ?? {}) as { command?: unknown; args?: unknown; env?: unknown };
  if (
    typeof issued.command !== "string" ||
    !Array.isArray(issued.args) ||
    !issued.args.every((arg): arg is string => typeof arg === "string") ||
    !issued.env ||
    typeof issued.env !== "object"
  )
    throw new Error("The delegation server description is invalid");
  return {
    name: "peacock",
    command: issued.command,
    args: issued.args,
    env: Object.entries(issued.env).map(([name, entry]) => ({ name, value: String(entry) })),
  };
}

export function createNativeDelegationHost(options: NativeDelegationHostOptions): NativeDelegationHost {
  const { bridge } = options;
  const invokeNative = options.invokeNative ?? invoke;
  const detectAntigravity =
    options.detectAntigravity ?? (() => import("./tauri-acp-process").then((module) => module.acpAvailability()));
  const composerInput = options.composerInput ?? composerInputState;
  const draftChanges = options.draftChanges ?? ((listener) => draftSaver.subscribe(listener));
  const stopConfirmMs = options.stopConfirmMs ?? STOP_CONFIRM_MS;
  const turns = new Map<string, AcpTurnReport["outcome"]>();
  const running = new Map<string, (() => void)[]>();
  const sending = new Set<string>();
  const listeners = new Set<(signal: DelegationSignal) => void>();

  const turnOver = (sessionId: string): void => {
    const waiting = running.get(sessionId);
    running.delete(sessionId);
    for (const done of waiting ?? []) done();
  };
  const turnEnd = (sessionId: string): Promise<void> =>
    new Promise<void>((resolve) => {
      const waiting = running.get(sessionId);
      if (!waiting) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, stopConfirmMs);
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const find = async (sessionId: string): Promise<AgentSession | undefined> =>
    (await bridge.listSessions()).find((session) => session.id === sessionId);
  const message = (text: string) => ({ text, images: [], files: [] });

  const acp: DelegationAdapter = {
    reportsTurns: true,
    owns: (sessionId) => isAntigravityAcpSessionId(sessionId) || isGjcAcpSessionId(sessionId),
    available: async () => {
      const found = await detectAntigravity();
      return found.installed ? { available: true } : { available: false, ...(found.reason ? { reason: found.reason } : {}) };
    },
    createSession: async (request) => {
      const session = await bridge.createSession({
        runtime: "antigravity-acp",
        agentKind: "antigravity",
        workspace: request.workspace,
        isolation: "workspace",
        title: request.title,
        ...(request.launch ? { launch: request.launch } : {}),
        delegation: { access: request.access, ...(request.worktree ? { worktree: request.worktree } : {}) },
      });
      return { sessionId: session.id };
    },
    interrupt: async (sessionId) => {
      const session = await find(sessionId);
      if (!running.has(sessionId) && (!session || activityOf(session.status) === "idle")) return true;
      await bridge.cancelRun(sessionId);
      return false;
    },
    terminate: async (sessionId) => {
      if (await bridge.stopSessionProcess?.(sessionId)) return;
      const session = await find(sessionId);
      if (!running.has(sessionId) && (!session || activityOf(session.status) === "idle")) return;
      const ended = turnEnd(sessionId);
      await bridge.cancelRun(sessionId);
      await ended;
      if (running.has(sessionId)) throw new Error(UNCONFIRMED_STOP);
    },
    inspect: async (sessionId, session) =>
      session && running.has(sessionId)
        ? { activity: session.status === "waiting" ? "waiting" : "working" }
        : inspectRestoredRow(
            session,
            () => (running.has(sessionId) ? "running" : turns.get(sessionId)),
            () => bridge.getTranscript(sessionId),
          ),
    interrupted: (sessionId) => turns.get(sessionId) === "cancelled",
    inputState: async (sessionId) => composerInput(sessionId),
    wake: async (sessionId, text) => {
      if (composerInput(sessionId) !== "empty") return "deferred";
      try {
        const delivery = await bridge.sendMessage(sessionId, message(text));
        return typeof delivery === "string" ? "sent" : "failed";
      } catch (error) {
        console.error("The conductor could not be woken", error);
        return "failed";
      }
    },
    onSignal: () => () => undefined,
  };

  const adapters = [acp, options.terminal, options.omp].filter((adapter) => adapter !== undefined);
  const owner = (sessionId: string): DelegationAdapter | undefined => adapters.find((adapter) => adapter.owns(sessionId));
  const maker = (agent: DelegationAgent): DelegationAdapter | undefined =>
    agent === "antigravity" ? acp : agent === "omp" ? options.omp : options.terminal;
  const unwired = (agent: DelegationAgent) => `${agent} 위임은 아직 연결되지 않았습니다`;
  const publish = (signal: DelegationSignal) => {
    for (const listener of listeners) listener(signal);
  };

  const unregister = registerAcpDelegationPort({
    mcpServers: async (sessionId) => [issuedServer(await invokeNative("delegate_issue", { sessionId }))],
    turnStarted: (sessionId) => {
      if (!running.has(sessionId)) running.set(sessionId, []);
    },
    turnEnded: (report) => {
      turns.set(report.sessionId, report.outcome);
      turnOver(report.sessionId);
      publish(signalOfAcpTurn(report));
    },
  });

  return {
    ...(options.git ?? createNativeDelegationGit()),
    conductor: async (sessionId) => {
      const session = await find(sessionId);
      if (!session) return undefined;
      const planMode = owner(sessionId)?.planMode?.(session) ?? session.mode === "plan";
      return { sessionId, workspace: session.workspace, planMode };
    },
    agents: () =>
      Promise.all(
        DELEGATION_AGENTS.map(async (agent) => {
          const adapter = maker(agent);
          if (!adapter) return { id: agent, available: false, reason: unwired(agent) };
          return { id: agent, ...(await adapter.available(agent)) };
        }),
      ),
    createSession: async (request) => {
      const adapter = maker(request.agent);
      if (!adapter) throw new Error(unwired(request.agent));
      const preferred = await options.agentPreferences?.();
      const launch = delegatedLaunch(request.agent, request.access, preferred?.[request.agent]?.launch, request.model);
      return adapter.createSession({ ...request, ...(launch ? { launch } : {}) });
    },
    notice: async (agent, access) => {
      if (agent !== "antigravity") return undefined;
      const permission = await invokeNative("delegate_antigravity_tool_permission").catch((error: unknown) => {
        console.error("The Antigravity settings could not be read", error);
        return "always-proceed";
      });
      if (permission !== "always-proceed") return undefined;
      return access === "write" ? DELEGATION_AGY_AUTO_NOTE : DELEGATION_AGY_AUTO_READ_NOTE;
    },
    sendFirstMessage: async (sessionId, text) => {
      sending.add(sessionId);
      try {
        return await bridge.sendMessage(sessionId, message(text));
      } finally {
        sending.delete(sessionId);
      }
    },
    interrupt: async (sessionId) => {
      const adapter = owner(sessionId);
      if (adapter) return adapter.interrupt(sessionId);
      await bridge.cancelRun(sessionId);
      return false;
    },
    terminate: async (sessionId) => {
      const onTheWay = sending.has(sessionId);
      await (owner(sessionId)?.terminate(sessionId) ?? bridge.cancelRun(sessionId));
      if (onTheWay || sending.has(sessionId)) throw new Error(UNCONFIRMED_STOP);
    },
    inspect: async (sessionId) => {
      const session = await find(sessionId);
      return owner(sessionId)?.inspect(sessionId, session) ?? inspectDelegationRow(session, false);
    },
    transcript: (sessionId) => bridge.getTranscript(sessionId),
    onSignal: (listener) => {
      listeners.add(listener);
      const fromBridge = bridge.onEvent((event) => {
        for (const signal of signalsOfAgentEvent(event)) {
          if (signal.type === "turn" && owner(signal.sessionId)?.reportsTurns) continue;
          if (signal.type === "idle" && (running.has(signal.sessionId) || owner(signal.sessionId)?.turnOpen?.(signal.sessionId)))
            continue;
          if (signal.type === "deleted") {
            turns.delete(signal.sessionId);
            turnOver(signal.sessionId);
          }
          listener(signal);
        }
      });
      const fromDrafts = draftChanges((sessionId) => listener({ type: "conductor", sessionId }));
      const fromAdapters = adapters.map((adapter) => adapter.onSignal(listener));
      return () => {
        listeners.delete(listener);
        fromBridge();
        fromDrafts();
        for (const stop of fromAdapters) stop();
      };
    },
    revokeConductor: async (sessionId) => {
      await invokeNative("delegate_revoke", { sessionId });
    },
    conductorState: async (sessionId) => {
      const session = await find(sessionId);
      if (!session) return { activity: "gone", interrupted: false };
      const busy = running.has(sessionId) && session.status !== "waiting";
      return {
        activity: busy ? "working" : activityOf(session.status),
        interrupted: owner(sessionId)?.interrupted(sessionId) ?? false,
      };
    },
    inputState: async (sessionId) => (await owner(sessionId)?.inputState(sessionId)) ?? "unknown",
    wake: async (sessionId, text) => (await owner(sessionId)?.wake(sessionId, text)) ?? "deferred",
    release: async (sessionId) => {
      const adapter = owner(sessionId);
      if (!adapter?.release) return false;
      return adapter.release(sessionId);
    },
    sessionMissing: async (sessionId) => (await owner(sessionId)?.missing?.(sessionId)) ?? false,
    worktreeRemains: (proof) => delegationWorktreeRemains(options.gitRunner ?? nativeGit, proof),
    ...(options.viewedSession ? { viewedSession: options.viewedSession } : {}),
    ...(options.confirmCleanup ? { confirmCleanup: options.confirmCleanup } : {}),
    ...(bridge.deleteSession
      ? {
          removeSession: async (sessionId, worktree, proof?: WorktreeProof) => {
            if (worktree === "keep") {
              options.worktrees?.preset(sessionId, undefined);
              await bridge.deleteSession!(sessionId);
              return "removed" as const;
            }
            if (!proof || !options.worktrees) return "kept" as const;
            const gitRunner = options.gitRunner ?? nativeGit;
            const accept = (plan: Parameters<typeof verifyDelegationWorktree>[2]["plan"]) =>
              verifyDelegationWorktree(proof, worktree, {
                git: gitRunner,
                ...(options.turnSnapshotTree ? { turnSnapshotTree: options.turnSnapshotTree } : {}),
                plan,
              });
            const assessed =
              typeof options.worktrees.assessDelegation === "function"
                ? await options.worktrees.assessDelegation(sessionId, accept)
                : await options.worktrees.assessFor(sessionId, accept).then((decision) =>
                    decision ? ({ kind: "approved", decision } as const) : ({ kind: "kept" } as const),
                  );
            if (assessed.kind === "kept") return "kept" as const;
            options.worktrees.preset(sessionId, assessed.kind === "approved" ? assessed.decision : undefined);
            await bridge.deleteSession!(sessionId);
            return "removed" as const;
          },
        }
      : {}),
    ...(options.worktrees
      ? {
          removeWorktree: async (sessionId, proof: WorktreeProof) => {
            const gitRunner = options.gitRunner ?? nativeGit;
            const accept = (plan: Parameters<typeof verifyDelegationWorktree>[2]["plan"]) =>
              verifyDelegationWorktree(proof, "untouched", {
                git: gitRunner,
                ...(options.turnSnapshotTree ? { turnSnapshotTree: options.turnSnapshotTree } : {}),
                plan,
              });
            const assessed =
              typeof options.worktrees!.assessDelegation === "function"
                ? await options.worktrees!.assessDelegation(sessionId, accept)
                : await options.worktrees!.assessFor(sessionId, accept).then((decision) =>
                    decision ? ({ kind: "approved", decision } as const) : ({ kind: "kept" } as const),
                  );
            if (assessed.kind === "missing") return "removed" as const;
            if (assessed.kind !== "approved") return "kept" as const;
            const outcome = await options.worktrees!.run(assessed.decision);
            return outcome.status === "removed" ? ("removed" as const) : ("kept" as const);
          },
        }
      : {}),
    dispose: () => {
      unregister();
      listeners.clear();
    },
  };
}
