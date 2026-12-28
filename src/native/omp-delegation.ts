import { inspectRestoredRow, type DelegationAdapter } from "./native-delegation-host";
import type { DelegationSignal } from "./native-delegation";
import type { OmpTurnResult, TauriGjcBridge } from "./tauri-gjc-bridge";

export type OmpDelegationBridge = Pick<
  TauriGjcBridge,
  "createSession" | "cancelRun" | "isOmpSession" | "ompTurnActive" | "stopOmpProcess" | "onOmpTurn" | "getTranscript"
>;

export interface OmpDelegationAdapterOptions {
  bridge: OmpDelegationBridge;
  available?: () => Promise<{ available: boolean; reason?: string }>;
  stopTimeoutMs?: number;
}

export function signalOfOmpTurn({ sessionId, outcome, answer, detail, exitCode }: OmpTurnResult): DelegationSignal {
  if (outcome === "exited") return { type: "exited", sessionId, exitCode };
  return { type: "turn", sessionId, outcome, ...(answer ? { answer } : {}), ...(detail ? { detail } : {}) };
}

export function createOmpDelegationAdapter(options: OmpDelegationAdapterOptions): DelegationAdapter {
  const { bridge } = options;
  const results = new Map<string, OmpTurnResult["outcome"]>();

  return {
    reportsTurns: true,
    owns: (sessionId) => bridge.isOmpSession(sessionId),
    available: async () => (options.available ? options.available() : { available: true }),
    createSession: async (request) => {
      const session = await bridge.createSession({
        runtime: "omp-rpc",
        agentKind: "omp",
        workspace: request.workspace,
        isolation: "workspace",
        title: request.title,
        ...(request.launch ? { launch: request.launch } : {}),
        delegation: { access: request.access, ...(request.worktree ? { worktree: request.worktree } : {}) },
      });
      return { sessionId: session.id };
    },
    interrupt: async (sessionId) => {
      if (!bridge.ompTurnActive(sessionId)) return true;
      await bridge.cancelRun(sessionId);
      return false;
    },
    terminate: (sessionId) => bridge.stopOmpProcess(sessionId, options.stopTimeoutMs),
    release: async (sessionId) => {
      if (bridge.ompTurnActive(sessionId)) return false;
      await bridge.stopOmpProcess(sessionId, options.stopTimeoutMs);
      return true;
    },
    inspect: async (sessionId, session) =>
      session && bridge.ompTurnActive(sessionId)
        ? { activity: session.status === "waiting" ? "waiting" : "working" }
        : inspectRestoredRow(
            session,
            () => results.get(sessionId),
            () => bridge.getTranscript(sessionId),
          ),
    planMode: () => false,
    interrupted: (sessionId) => results.get(sessionId) === "cancelled",
    inputState: async () => "unknown",
    wake: async () => "deferred",
    onSignal: (listener) =>
      bridge.onOmpTurn((result) => {
        results.set(result.sessionId, result.outcome);
        listener(signalOfOmpTurn(result));
      }),
  };
}
