import type { AgentSession, MessageDelivery } from "../../shared/agent-contract";
import { turnAnswer, type DelegationAgent, type DelegationWakeOutcome } from "../../shared/delegation";
import { isTerminalSessionId } from "../../shared/terminal-ipc";
import type {
  DelegationInputState,
  DelegationInspectOptions,
  DelegationSessionRequest,
  DelegationSessionState,
  DelegationSignal,
} from "./native-delegation";
import { composerInputState, type DelegationAdapter } from "./native-delegation-host";
import type { TauriTerminalBridge } from "./tauri-terminal-bridge";
import {
  completedAnswerOf,
  createTranscriptTailCache,
  transcriptReading,
  turnEnding,
  type TranscriptReading,
  type TurnEnding,
} from "./terminal-agent-answers";
import { CODEX_SILENT_DETAIL } from "./terminal-agent-codex";
import { onTerminalDraftChange, terminalDraftActive } from "./terminal-agent-composer";
import type { TerminalAgentSignal } from "./terminal-agent-controller";
import { canConduct, delegationOf, orchestratorOf } from "./terminal-agent-delegation";
import { promptDigest, promptDigests, TerminalInputLedger, unwrapPastes } from "./terminal-agent-input";

export interface TerminalDelegationTiming {
  deliveryTimeoutMs: number;
  startupNoticeMs: number;
  silentMs: number;
  acceptMs: number;
  pollMs: number;
  watchMs: number;
  answerMs: number;
  backgroundMs: number;
  settleMs: number;
  settledMs: number;
  resubmitMs: readonly number[];
}

export interface TerminalDelegationOptions {
  terminal: Pick<TauriTerminalBridge, "createSession" | "getTranscript" | "findAgent" | "agents">;
  composerInput?: (sessionId: string) => DelegationInputState;
  timing?: Partial<TerminalDelegationTiming>;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

const DEFAULT_TIMING: TerminalDelegationTiming = {
  deliveryTimeoutMs: 10 * 60_000,
  startupNoticeMs: 20_000,
  silentMs: 60_000,
  acceptMs: 60_000,
  pollMs: 250,
  watchMs: 2_000,
  answerMs: 5_000,
  backgroundMs: 10 * 60_000,
  settleMs: 15_000,
  settledMs: 2_000,
  resubmitMs: [1_500, 4_000],
};
const TAIL_BYTES = 256 * 1024;
const CLOCK_SLACK_MS = 2_000;
const INPUT_NOTICE_MS = 300;
const ANSWER_STEPS_MS = [80, 150, 250];
const DELIVERY_FALLBACK_POLLS = 4;
const START_SETTLE_MS = 35_000;
const NOT_READY = "워커 에이전트가 작업을 받을 준비가 되지 않았습니다";
const NEEDS_TERMINAL = "워커 터미널에서 시작 확인이 필요합니다";
const NOT_ACCEPTED = "워커가 작업을 받지 않았습니다";
const CANCELLED = "위임이 취소되어 작업을 보내지 않았습니다";
const WAITING_ON_BACKGROUND = "백그라운드 작업이 끝나기를 기다리고 있습니다";

interface Delivery {
  cancelled: boolean;
  done: Promise<void>;
  nudge: () => void;
}

interface Turn {
  at: number;
  turnId?: string;
  stamp?: string;
  completedSeen?: boolean;
  watch?: ReturnType<typeof setTimeout>;
}

interface Acceptance {
  stopped: boolean;
  timeout?: ReturnType<typeof setTimeout>;
  retry?: ReturnType<typeof setTimeout>;
}

type Worker = "claude" | "codex";

export type TerminalDelegationAdapter = DelegationAdapter & {
  release(sessionId: string): Promise<boolean>;
};

export function createTerminalDelegationAdapter(options: TerminalDelegationOptions): TerminalDelegationAdapter {
  const { terminal } = options;
  const agents = terminal.agents;
  const composerInput = options.composerInput ?? composerInputState;
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string, error?: unknown) => console.error(`terminal delegation: ${message}`, error ?? ""));
  const ledger = new TerminalInputLedger();
  const listeners = new Set<(signal: DelegationSignal) => void>();
  const turns = new Map<string, Turn>();
  const interrupted = new Set<string>();
  const expecting = new Set<string>();
  const deliveries = new Map<string, Delivery>();
  const holds = new Map<string, () => void>();
  const chains = new Map<string, Promise<void>>();
  const confirmations = new Map<string, Promise<void>>();
  const waiting = new Map<string, ReturnType<typeof setInterval>>();
  const notices = new Map<string, ReturnType<typeof setTimeout>>();
  const background = new Map<string, ReturnType<typeof setTimeout>>();
  const wakes = new Map<string, string>();
  const accepting = new Map<string, Acceptance>();
  const cancelling = new Set<string>();

  const tails = createTranscriptTailCache((location, offset, limit) =>
    agents["options"].readTranscript(location, offset, limit),
  );

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const message = (text: string) => ({ text, images: [], files: [] });
  const publish = (signal: DelegationSignal) => {
    for (const listener of [...listeners]) listener(signal);
  };
  const workerKind = (sessionId: string): Worker | undefined => {
    const record = agents.sessionRecord(sessionId);
    return record && delegationOf(record) && canConduct(record.agentKind) ? (record.agentKind as Worker) : undefined;
  };
  const agentKind = (sessionId: string): Worker | undefined => {
    const kind = agents.sessionRecord(sessionId)?.agentKind;
    return canConduct(kind) ? (kind as Worker) : undefined;
  };
  const isConductor = (sessionId: string): boolean => {
    const record = agents.sessionRecord(sessionId);
    return record !== undefined && orchestratorOf(record);
  };
  const row = (sessionId: string): AgentSession | undefined => {
    const record = agents.sessionRecord(sessionId);
    return record ? agents.row(record) : undefined;
  };
  const inTurn = (sessionId: string): boolean => {
    const status = row(sessionId)?.status;
    return status === "running" || status === "starting" || status === "waiting";
  };

  const chain = (sessionId: string, task: () => Promise<void> | void): void => {
    const next = (chains.get(sessionId) ?? Promise.resolve())
      .then(task)
      .catch((error: unknown) => log(`could not follow ${sessionId}`, error));
    chains.set(sessionId, next);
  };

  const resumedWork = (sessionId: string): void => {
    clearTimeout(background.get(sessionId));
    background.delete(sessionId);
  };

  const stopAccepting = (sessionId: string): void => {
    const token = accepting.get(sessionId);
    if (!token) return;
    token.stopped = true;
    clearTimeout(token.timeout);
    clearTimeout(token.retry);
    accepting.delete(sessionId);
  };

  const closeTurn = (sessionId: string): Turn | undefined => {
    resumedWork(sessionId);
    cancelling.delete(sessionId);
    const turn = turns.get(sessionId);
    if (turn?.watch !== undefined) clearTimeout(turn.watch);
    turns.delete(sessionId);
    return turn;
  };

  const answerVisible = async (sessionId: string, answer: string | undefined): Promise<void> => {
    const expected = answer?.trim().slice(-200);
    const deadline = now() + timing.answerMs;
    for (let attempt = 0; ; attempt += 1) {
      const found = turnAnswer(await terminal.getTranscript(sessionId).catch(() => []));
      if (found.closed && found.text && (!expected || found.text.includes(expected))) return;
      const left = deadline - now();
      if (left <= 0) return;
      await sleep(Math.min(left, timing.pollMs, ANSWER_STEPS_MS[attempt] ?? timing.pollMs));
    }
  };

  const complete = (sessionId: string, answer: string | undefined): void => {
    closeTurn(sessionId);
    stopAccepting(sessionId);
    expecting.delete(sessionId);
    interrupted.delete(sessionId);
    if (!workerKind(sessionId)) return;
    const trimmed = answer?.trim();
    chain(sessionId, async () => {
      await answerVisible(sessionId, answer);
      publish({ type: "turn", sessionId, outcome: "completed", ...(trimmed ? { answer: trimmed } : {}) });
    });
  };

  const fail = (sessionId: string, ending: TurnEnding): void => {
    const asked = cancelling.has(sessionId) && ending.outcome === "cancelled";
    closeTurn(sessionId);
    stopAccepting(sessionId);
    expecting.delete(sessionId);
    if (ending.outcome === "cancelled") interrupted.add(sessionId);
    agents.noteTurnStopped(sessionId, ending.outcome === "cancelled" ? "idle" : "error");
    if (ending.outcome === "cancelled" && isConductor(sessionId)) publish({ type: "conductor", sessionId });
    if (!workerKind(sessionId) || ending.outcome === "completed") return;
    const { outcome, detail } = ending;
    chain(sessionId, async () => {
      if (asked && (await agents.mayLeaveWork(sessionId))) await terminate(sessionId);
      publish({ type: "turn", sessionId, outcome, ...(detail ? { detail } : {}) });
    });
  };

  const readEnding = async (sessionId: string, turn: Turn): Promise<TurnEnding | undefined> => {
    const kind = agentKind(sessionId);
    if (!kind) return undefined;
    const location = await agents.transcriptLocation(sessionId);
    if (!location) return undefined;
    const options = { ...(turn.turnId ? { turnId: turn.turnId } : {}), since: turn.at - CLOCK_SLACK_MS };
    return tails.derive(sessionId, "ending", location, (tail) => turnEnding(kind, tail, options), {
      bytes: TAIL_BYTES,
      variant: JSON.stringify([kind, options]),
    });
  };

  const transcriptStamp = async (sessionId: string): Promise<string | undefined> => {
    const location = await agents.transcriptLocation(sessionId);
    return location ? tails.stamp(location) : undefined;
  };

  const readState = async (sessionId: string): Promise<{ turn: TranscriptReading["turn"]; answer?: string }> => {
    const kind = agentKind(sessionId);
    if (!kind) return { turn: "none" };
    const ledgerTurn = agents["turns"].get(sessionId);
    const reading = await (async () => {
      const location = await agents.transcriptLocation(sessionId);
      if (!location) return undefined;
      return tails.derive(sessionId, "state", location, (tail) => transcriptReading(kind, tail), { variant: kind });
    })().catch(() => undefined);
    const current = agents["turns"].get(sessionId);
    const answer = current === ledgerTurn ? completedAnswerOf(current, reading?.answer) : undefined;
    return { turn: reading?.turn ?? "none", ...(answer ? { answer: answer.text } : {}) };
  };

  const watch = (sessionId: string, turn: Turn): void => {
    turn.watch = setTimeout(() => {
      void (async () => {
        if (turns.get(sessionId) !== turn) return;
        const stamp = await transcriptStamp(sessionId);
        if (turns.get(sessionId) !== turn) return;
        if (stamp !== undefined && (stamp !== turn.stamp || turn.completedSeen)) {
          const grew = turn.stamp !== undefined && stamp !== turn.stamp;
          turn.stamp = stamp;
          const ending = await readEnding(sessionId, turn);
          if (turns.get(sessionId) !== turn) return;
          if (ending?.outcome === "completed") {
            if (turn.completedSeen) {
              agents.noteTurnStopped(sessionId, "idle");
              complete(sessionId, ending.answer);
              return;
            }
            turn.completedSeen = true;
          } else if (ending) {
            fail(sessionId, ending);
            return;
          } else if (grew && workerKind(sessionId) && row(sessionId)?.status === "running") {
            publish({ type: "working", sessionId });
          }
        }
        watch(sessionId, turn);
      })().catch((error: unknown) => {
        log(`could not read the turn of ${sessionId}`, error);
        if (turns.get(sessionId) === turn) watch(sessionId, turn);
      });
    }, timing.watchMs);
  };

  const openTurn = (sessionId: string, turnId?: string, at: number = now()): void => {
    closeTurn(sessionId);
    const turn: Turn = { at, ...(turnId ? { turnId } : {}) };
    turns.set(sessionId, turn);
    watch(sessionId, turn);
  };

  const awaitBackground = (sessionId: string): void => {
    expecting.delete(sessionId);
    if (!turns.has(sessionId)) openTurn(sessionId);
    resumedWork(sessionId);
    background.set(
      sessionId,
      setTimeout(() => {
        background.delete(sessionId);
        publish({ type: "needs_user", sessionId, summary: WAITING_ON_BACKGROUND });
      }, timing.backgroundMs),
    );
  };

  const errored = async (sessionId: string): Promise<void> => {
    const turn = turns.get(sessionId) ?? (expecting.has(sessionId) ? { at: now() } : undefined);
    if (!turn) return;
    let ending: TurnEnding | undefined;
    for (let attempt = 0; attempt < 5 && !ending; attempt += 1) {
      if (attempt > 0) await sleep(timing.pollMs);
      ending = await readEnding(sessionId, turn).catch(() => undefined);
      if (ending?.outcome === "completed") ending = undefined;
    }
    if (turns.has(sessionId) && turns.get(sessionId) !== turn) return;
    if (!turns.has(sessionId) && !expecting.has(sessionId)) return;
    fail(sessionId, ending ?? { outcome: "failed", detail: "Codex가 오류로 턴을 끝냈습니다" });
  };

  const noticeInput = (sessionId: string): void => {
    if (!isConductor(sessionId) || notices.has(sessionId)) return;
    notices.set(
      sessionId,
      setTimeout(() => {
        notices.delete(sessionId);
        publish({ type: "conductor", sessionId });
      }, INPUT_NOTICE_MS),
    );
  };

  const terminalRow = (sessionId: string) => agents.terminalRow(sessionId).catch(() => undefined);

  const forget = (sessionId: string): void => {
    stopAccepting(sessionId);
    closeTurn(sessionId);
    const delivery = deliveries.get(sessionId);
    if (delivery) delivery.cancelled = true;
    delivery?.nudge();
    holds.get(sessionId)?.();
    holds.delete(sessionId);
    expecting.delete(sessionId);
    interrupted.delete(sessionId);
    wakes.delete(sessionId);
    stopAccepting(sessionId);
    tails.forget(sessionId);
    confirmations.delete(sessionId);
    ledger.forget(sessionId);
    clearInterval(waiting.get(sessionId));
    waiting.delete(sessionId);
    clearTimeout(notices.get(sessionId));
    notices.delete(sessionId);
  };

  const onTerminalSignal = (signal: TerminalAgentSignal): void => {
    const { sessionId } = signal;
    if (!agentKind(sessionId) || (!workerKind(sessionId) && !isConductor(sessionId))) return;
    switch (signal.type) {
      case "submitted": {
        stopAccepting(sessionId);
        interrupted.delete(sessionId);
        openTurn(sessionId, signal.turnId);
        const prompt = signal.prompt?.trim();
        const typed = prompt && !prompt.startsWith("<task-notification") ? promptDigests(signal.prompt!).catch(() => undefined) : undefined;
        const reading = Promise.all([terminalRow(sessionId), typed]);
        const confirmed = (confirmations.get(sessionId) ?? Promise.resolve())
          .then(async () => {
            const [found, digests] = await reading;
            ledger.confirm(sessionId, found, digests);
            noticeInput(sessionId);
          })
          .catch((error: unknown) => log(`could not read the input of ${sessionId}`, error));
        confirmations.set(sessionId, confirmed);
        const sent = wakes.get(sessionId);
        const woken =
          prompt !== undefined && sent !== undefined && (sent === prompt || sent === unwrapPastes(signal.prompt!)?.trim());
        if (woken) wakes.delete(sessionId);
        if (expecting.delete(sessionId) || woken || prompt?.startsWith("<task-notification")) return;
        chain(sessionId, () => publish({ type: "user_message", sessionId }));
        return;
      }
      case "completed":
        stopAccepting(sessionId);
        if (!signal.background || !workerKind(sessionId)) complete(sessionId, signal.answer);
        else if (agents.launchState(sessionId).state !== "exited") awaitBackground(sessionId);
        return;
      case "interrupted":
        stopAccepting(sessionId);
        fail(sessionId, { outcome: "cancelled" });
        return;
      case "working":
        stopAccepting(sessionId);
        resumedWork(sessionId);
        return;
      case "error":
        stopAccepting(sessionId);
        void errored(sessionId).catch((error: unknown) => log(`could not settle the error of ${sessionId}`, error));
        return;
      case "input":
        if (signal.key === "escape" && inTurn(sessionId)) interrupted.add(sessionId);
        noticeInput(sessionId);
        return;
      case "exited": {
        stopAccepting(sessionId);
        closeTurn(sessionId);
        stopAccepting(sessionId);
        expecting.delete(sessionId);
        const exit = {
          type: "exited" as const,
          sessionId,
          exitCode: signal.exitCode,
          ...(signal.killed ? { killed: true } : {}),
        };
        if (workerKind(sessionId)) chain(sessionId, () => publish(exit));
        else chain(sessionId, async () => publish((await resumable(sessionId)) ? { ...exit, resumable: true } : exit));
        return;
      }
    }
  };

  const resumable = async (sessionId: string): Promise<boolean> => {
    try {
      return (await agents.transcriptSize(sessionId)) !== undefined;
    } catch (error) {
      log(`could not check whether ${sessionId} can be continued`, error);
      return true;
    }
  };

  agents.onSignal(onTerminalSignal);
  agents.onEvent((event) => {
    if (event.type === "session.deleted") forget(event.sessionId);
  });
  onTerminalDraftChange(noticeInput);

  const refuse = (detail: string): MessageDelivery => ({ kind: "not_executed", detail });

  const deliver = async (sessionId: string, kind: Worker, text: string): Promise<MessageDelivery> => {
    let finished = (): void => undefined;
    let nudged = false;
    let resume: (() => void) | undefined;
    const delivery: Delivery = {
      cancelled: false,
      nudge: () => {
        nudged = true;
        resume?.();
      },
      done: new Promise<void>((resolve) => {
        finished = resolve;
      }),
    };
    deliveries.set(sessionId, delivery);
    const unsubscribe = [
      agents.onSignal((signal) => {
        if (signal.sessionId === sessionId) delivery.nudge();
      }),
      agents.onEvent((event) => {
        const changed =
          (event.type === "session.updated" && event.session.id === sessionId) ||
          (event.type === "session.deleted" && event.sessionId === sessionId);
        if (changed) delivery.nudge();
      }),
    ];
    const pause = () =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resume = undefined;
          nudged = false;
          resolve();
        };
        const timer = setTimeout(done, timing.pollMs * DELIVERY_FALLBACK_POLLS);
        resume = done;
        if (nudged) done();
      });
    try {
      await agents.ensureTerminal(sessionId);
      const started = now();
      const deadline = started + timing.deliveryTimeoutMs;
      let asked = false;
      const ask = (summary: string) => {
        if (asked) return;
        asked = true;
        publish({ type: "needs_user", sessionId, summary });
      };
      for (;;) {
        if (delivery.cancelled) return refuse(CANCELLED);
        const state = agents.launchState(sessionId);
        if (state.state === "missing") return refuse(CANCELLED);
        if (state.state === "exited") return refuse(`워커 에이전트가 시작 중에 종료되었습니다 (${state.exitCode})`);
        if (state.state === "live") {
          if (state.blocked !== undefined) ask(state.blocked);
          else if (!state.reported && now() - started >= timing.startupNoticeMs && kind === "claude") ask(NEEDS_TERMINAL);
          if (kind === "codex" && !state.reported && !state.startup && now() - started >= timing.silentMs)
            return refuse(CODEX_SILENT_DETAIL);
          if (state.ready) {
            if (kind === "codex" && !state.hooked) return refuse("Codex 훅을 연결하지 못해 워커의 결과를 받을 수 없습니다");
            expecting.add(sessionId);
            const sent = await agents.sendMessage(sessionId, message(text));
            if (typeof sent === "string") {
              accept(sessionId, text);
              return sent;
            }
            expecting.delete(sessionId);
            await sleep(timing.pollMs);
            nudged = false;
          }
        }
        if (now() >= deadline) return refuse(NOT_READY);
        await pause();
      }
    } finally {
      for (const stop of unsubscribe) stop();
      deliveries.delete(sessionId);
      finished();
    }
  };

  const stillAccepting = (sessionId: string, token: Acceptance): boolean =>
    !token.stopped && accepting.get(sessionId) === token;

  const unaccepted = (sessionId: string): boolean => {
    if (!expecting.has(sessionId) || inTurn(sessionId) || turns.has(sessionId)) return false;
    if (interrupted.has(sessionId) || cancelling.has(sessionId) || background.has(sessionId)) return false;
    if (workerKind(sessionId) === undefined) return false;
    const state = agents.launchState(sessionId);
    return state.state === "live" && state.ready && state.blocked === undefined && !agents.hasPendingApproval(sessionId);
  };

  const scheduleResubmit = (
    sessionId: string,
    token: Acceptance,
    expect: { generation: number; seq: number },
    startedAt: number,
    attempt: number,
  ): void => {
    const offset = timing.resubmitMs[attempt];
    if (offset === undefined) return;
    token.retry = setTimeout(
      () => {
        void (async () => {
          if (!stillAccepting(sessionId, token)) return;
          if (unaccepted(sessionId) && !(await agents.resubmitIfUnchanged(sessionId, expect))) return;
          if (stillAccepting(sessionId, token)) scheduleResubmit(sessionId, token, expect, startedAt, attempt + 1);
        })().catch((error: unknown) => log(`could not submit the task of ${sessionId} again`, error));
      },
      Math.max(0, startedAt + offset - now()),
    );
  };

  const resubmitUnaccepted = async (sessionId: string, token: Acceptance, text: string, startedAt: number): Promise<void> => {
    const [found, digest] = await Promise.all([terminalRow(sessionId), promptDigest(text.trim().replaceAll("\x1b", ""))]);
    const input = found?.input;
    if (!stillAccepting(sessionId, token) || found?.running !== true) return;
    if (!input) {
      scheduleResubmit(sessionId, token, { generation: found.generation, seq: 0 }, startedAt, 0);
      return;
    }
    if (input.seq !== input.submitSeq || input.submitPasted !== true || input.submitHash !== digest) return;
    scheduleResubmit(sessionId, token, { generation: found.generation, seq: input.seq }, startedAt, 0);
  };

  const accept = (sessionId: string, text: string): void => {
    stopAccepting(sessionId);
    if (!expecting.has(sessionId)) return;
    const startedAt = now();
    const token: Acceptance = { stopped: false };
    accepting.set(sessionId, token);
    token.timeout = setTimeout(() => {
      stopAccepting(sessionId);
      if (!expecting.has(sessionId) || inTurn(sessionId)) return;
      fail(sessionId, { outcome: "failed", detail: NOT_ACCEPTED });
    }, timing.acceptMs);
    if (timing.resubmitMs.length === 0) return;
    void resubmitUnaccepted(sessionId, token, text, startedAt).catch((error: unknown) =>
      log(`could not read the submitted task of ${sessionId}`, error),
    );
  };

  const cancelDelivery = (sessionId: string): boolean => {
    const delivery = deliveries.get(sessionId);
    const held = holds.get(sessionId);
    if (delivery) delivery.cancelled = true;
    delivery?.nudge();
    held?.();
    holds.delete(sessionId);
    return delivery !== undefined;
  };

  const settled = async (work: Promise<void>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The agent's process is still starting")), START_SETTLE_MS);
    });
    try {
      await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  const terminate = async (sessionId: string): Promise<void> => {
    const starting = deliveries.get(sessionId)?.done;
    cancelDelivery(sessionId);
    if (starting) await settled(starting);
    stopAccepting(sessionId);
    await agents.stopTerminal(sessionId);
    closeTurn(sessionId);
    stopAccepting(sessionId);
    expecting.delete(sessionId);
  };

  const release = async (sessionId: string): Promise<boolean> => {
    if (turns.has(sessionId) || expecting.has(sessionId) || deliveries.has(sessionId)) return false;
    if (accepting.has(sessionId) || cancelling.has(sessionId) || background.has(sessionId)) return false;
    if (agents.hasPendingApproval(sessionId)) return false;
    if (agents.launchState(sessionId).state !== "live") return true;
    await agents.stopTerminal(sessionId);
    return true;
  };

  const composerState = (sessionId: string): DelegationInputState =>
    terminalDraftActive(sessionId) || deliveries.has(sessionId) ? "draft" : composerInput(sessionId);

  const inputState = async (sessionId: string): Promise<DelegationInputState> => {
    const composed = composerState(sessionId);
    if (composed !== "empty") return composed;
    const found = await terminalRow(sessionId);
    const after = composerState(sessionId);
    return after !== "empty" ? after : ledger.state(sessionId, found);
  };

  const followUntilEmpty = (sessionId: string): void => {
    if (waiting.has(sessionId)) return;
    waiting.set(
      sessionId,
      setInterval(() => {
        void inputState(sessionId).then((state) => {
          const gone = agents.launchState(sessionId).state !== "live";
          if (state !== "empty" && !gone) return;
          clearInterval(waiting.get(sessionId));
          waiting.delete(sessionId);
          if (!gone) publish({ type: "conductor", sessionId });
        });
      }, timing.watchMs),
    );
  };

  const idleAtPrompt = (sessionId: string): boolean => {
    const state = agents.launchState(sessionId);
    return (
      state.state === "live" &&
      state.ready &&
      !interrupted.has(sessionId) &&
      !deliveries.has(sessionId) &&
      !agents.hasPendingApproval(sessionId)
    );
  };

  const wake = async (sessionId: string, text: string): Promise<DelegationWakeOutcome> => {
    if (workerKind(sessionId) || !idleAtPrompt(sessionId)) return "deferred";
    const found = await terminalRow(sessionId);
    if (!idleAtPrompt(sessionId)) return "deferred";
    if (composerState(sessionId) !== "empty" || ledger.state(sessionId, found) !== "empty" || !found?.input) {
      followUntilEmpty(sessionId);
      return "deferred";
    }
    try {
      wakes.set(sessionId, text.trim());
      const sent = await agents.sendIfUnchanged(sessionId, text, { generation: found.generation, seq: found.input.seq });
      if (sent) return "sent";
      wakes.delete(sessionId);
      followUntilEmpty(sessionId);
      return "deferred";
    } catch (error) {
      log(`could not wake ${sessionId}`, error);
      const detail = error instanceof Error ? error.message : String(error);
      return /response|timed out|timeout/iu.test(detail) ? "uncertain" : "failed";
    }
  };

  const takeOver = (sessionId: string): void => {
    if (!turns.has(sessionId)) openTurn(sessionId, undefined, 0);
  };

  const inspectSettled = async (sessionId: string): Promise<DelegationSessionState> => {
    const deadline = now() + timing.settledMs;
    for (;;) {
      const record = agents.sessionRecord(sessionId);
      if (!record || !agentKind(sessionId)) return { activity: "missing" };
      const listed = await agents.terminalRow(sessionId);
      if (!listed?.running) return { activity: "exited" };
      const { turn, answer } = await readState(sessionId);
      const status = agents.row(record).status;
      if (turn === "background") return { activity: "working" };
      if (status === "waiting") return { activity: "waiting" };
      if ((status === "running" || status === "starting") && (turn !== "completed" || agents.reportsStatus(sessionId)))
        return { activity: "working" };
      if (answer || turn === "completed") return { activity: "idle", turnCompleted: true };
      if (turn === "ended") return { activity: (await agents.mayLeaveWork(sessionId)) ? "working" : "idle" };
      const state = agents.launchState(sessionId);
      if ((state.state === "live" && state.reported && status !== "unknown") || now() >= deadline)
        return turn === "none" ? { activity: "idle", unsent: true } : { activity: "working" };
      await sleep(timing.pollMs);
    }
  };

  const inspect = async (
    sessionId: string,
    _session?: AgentSession,
    options?: DelegationInspectOptions,
  ): Promise<DelegationSessionState> => {
    if (options?.settled) {
      await agents.start();
      if (!agentKind(sessionId)) return { activity: "missing" };
      await agents.terminalsListed();
      return inspectSettled(sessionId);
    }
    await agents.start();
    if (!agentKind(sessionId)) return { activity: "missing" };
    await agents.terminalsListed();
    const record = agents.sessionRecord(sessionId);
    if (!record || !agentKind(sessionId)) return { activity: "missing" };
    const finished = async (activity: "idle" | "exited", answer: string | undefined): Promise<DelegationSessionState> => {
      await answerVisible(sessionId, answer);
      return { activity, turnCompleted: true };
    };
    let deadline = now() + timing.settleMs;
    for (;;) {
      if (!agentKind(sessionId)) return { activity: "missing" };
      const listed = await agents.terminalRow(sessionId).then(
        (found) => ({ found }),
        () => undefined,
      );
      if (!listed) {
        await sleep(timing.watchMs);
        deadline = now() + timing.settleMs;
        continue;
      }
      const { turn, answer } = await readState(sessionId);
      if (!listed.found?.running) {
        return answer || turn === "completed" ? finished("exited", answer) : { activity: "exited" };
      }
      const unsent = turn === "none" ? { unsent: true } : {};
      const status = agents.row(record).status;
      if (turn === "background") {
        takeOver(sessionId);
        awaitBackground(sessionId);
        return { activity: "working" };
      }
      if (status === "waiting") {
        takeOver(sessionId);
        return { activity: "waiting", ...unsent };
      }
      const busy = status === "running" || status === "starting";
      if (busy && (turn !== "completed" || agents.reportsStatus(sessionId))) {
        takeOver(sessionId);
        return { activity: "working", ...(agents.guessesStatus(sessionId) ? {} : { running: true as const }), ...unsent };
      }
      if (answer || turn === "completed") return finished("idle", answer);
      const state = agents.launchState(sessionId);
      const settledStatus = state.state === "live" && state.reported && status !== "unknown";
      if (turn === "ended" || settledStatus || now() >= deadline) {
        takeOver(sessionId);
        return turn === "none" ? { activity: "idle", ...unsent } : { activity: "working" };
      }
      await sleep(timing.pollMs);
    }
  };

  return {
    reportsTurns: true,
    owns: (sessionId) => isTerminalSessionId(sessionId),
    missing: (sessionId) => agents.sessionMissing(sessionId),
    available: async (agent: DelegationAgent) => {
      if (agent !== "claude" && agent !== "codex") return { available: false, reason: "터미널에서 지원하지 않는 에이전트입니다" };
      await agents.start();
      const found = await terminal.findAgent(agent);
      if (!found.installed) return { available: false, reason: found.reason ?? "설치되어 있지 않습니다" };
      return agents.hooksListening() ? { available: true } : { available: false, reason: "에이전트 훅을 시작하지 못했습니다" };
    },
    createSession: async (request: DelegationSessionRequest) => {
      const kind = request.agent;
      if (kind !== "claude" && kind !== "codex") throw new Error(`${kind} 위임은 터미널에서 지원하지 않습니다`);
      const session = await terminal.createSession({
        title: request.title,
        workspace: request.workspace,
        agentKind: kind,
        isolation: "workspace",
        ...(request.launch ? { launch: request.launch } : {}),
        ...(request.worktree ? { worktree: request.worktree } : {}),
        delegation: { access: request.access, ...(request.worktree ? { worktree: request.worktree } : {}) },
      });
      const release = agents.holdFirstMessage(session.id, (text) => deliver(session.id, kind, text));
      holds.set(session.id, release);
      return { sessionId: session.id };
    },
    interrupt: async (sessionId) => {
      if (expecting.has(sessionId)) {
        const typing = deliveries.get(sessionId)?.done;
        cancelDelivery(sessionId);
        if (typing) await settled(typing);
        stopAccepting(sessionId);
      } else if (cancelDelivery(sessionId)) return true;
      await agents.terminalsListed();
      if (agents.launchState(sessionId).state !== "live") return true;
      if (!expecting.has(sessionId)) {
        if (workerKind(sessionId) === "claude" && (await agents.mayLeaveWork(sessionId))) {
          await terminate(sessionId);
          return true;
        }
        if (!turns.has(sessionId) && !inTurn(sessionId)) return true;
        cancelling.add(sessionId);
      }
      await agents.cancelRun(sessionId);
      return false;
    },
    terminate,
    release,
    turnOpen: (sessionId) => workerKind(sessionId) !== undefined && (turns.has(sessionId) || expecting.has(sessionId)),
    inspect,
    planMode: (session) => agents.permissionMode(session.id) === "plan",
    interrupted: (sessionId) => interrupted.has(sessionId),
    inputState,
    wake,
    onSignal: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
