import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentSession,
  CreateSessionInput,
  MessageDelivery,
  SessionStatus,
  TranscriptItem,
} from "../../shared/agent-contract";
import { registeredAcpDelegationPort } from "./acp-delegation";
import { draftSaver } from "../composer-draft-store";
import { DELEGATION_AGY_AUTO_NOTE, DELEGATION_AGY_AUTO_READ_NOTE } from "../../shared/delegation";
import { createDelegationCoordinator, type DelegationSignal } from "./native-delegation";
import {
  acpTurnAnswer,
  composerInputState,
  createNativeDelegationHost,
  type DelegationAdapter,
  type NativeDelegationHost,
  type NativeDelegationHostOptions,
} from "./native-delegation-host";

const agy = (n: number) => `agy-00000000-0000-4000-8000-00000000000${n}`;

function row(id: string, status: SessionStatus = "idle", extra: Partial<AgentSession> = {}): AgentSession {
  return { id, title: id, workspace: "/work/app", status, ...extra } as AgentSession;
}

function fakeBridge(rows: AgentSession[] = []) {
  const sessions = [...rows];
  const listeners = new Set<(event: AgentEvent) => void>();
  const transcripts = new Map<string, TranscriptItem[]>();
  let next = 5;
  return {
    sessions,
    transcripts,
    emit: (event: AgentEvent) => {
      for (const listener of listeners) listener(event);
    },
    listSessions: async () => sessions.map((session) => ({ ...session })),
    createSession: vi.fn(async (input: CreateSessionInput) => {
      const made = row(agy(next++), "idle", { workspace: input.workspace });
      sessions.push(made);
      return made;
    }),
    sendMessage: vi.fn(async () => "prompt" as const),
    cancelRun: vi.fn(async () => undefined),
    getTranscript: async (sessionId: string) => transcripts.get(sessionId) ?? [],
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function fakeAdapter(owned: string, extra: Partial<DelegationAdapter> = {}): DelegationAdapter {
  return {
    owns: (sessionId) => sessionId.startsWith(owned),
    available: async () => ({ available: true }),
    createSession: vi.fn(async () => ({ sessionId: `${owned}1` })),
    interrupt: vi.fn(async () => true),
    terminate: vi.fn(async () => undefined),
    inspect: async () => ({ activity: "exited" }),
    interrupted: () => true,
    inputState: async () => "draft",
    wake: async () => "sent",
    onSignal: () => () => undefined,
    ...extra,
  };
}

const hosts: NativeDelegationHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
  vi.unstubAllGlobals();
});

function setup(rows: AgentSession[] = [], options: Partial<NativeDelegationHostOptions> = {}) {
  const bridge = fakeBridge(rows);
  const invokeNative = vi.fn(async (command: string): Promise<unknown> =>
    command === "delegate_issue"
      ? { command: "/app/themis", args: ["--delegate-mcp"], env: { THEMIS_DELEGATE_SOCKET: "/tmp/s" } }
      : undefined,
  );
  const composer = { state: "empty" as "empty" | "draft" | "unknown" };
  const drafts = new Set<(sessionId: string) => void>();
  const host = createNativeDelegationHost({
    bridge,
    invokeNative,
    detectAntigravity: async () => ({ installed: true, binary: "/bin/agy" }),
    composerInput: () => composer.state,
    draftChanges: (listener) => {
      drafts.add(listener);
      return () => {
        drafts.delete(listener);
      };
    },
    stopConfirmMs: 30,
    ...options,
  });
  hosts.push(host);
  const port = registeredAcpDelegationPort()!;
  const signals: DelegationSignal[] = [];
  host.onSignal((signal) => signals.push(signal));
  const draftChanged = (sessionId: string) => {
    for (const listener of drafts) listener(sessionId);
  };
  return { bridge, invokeNative, composer, host, port, signals, draftChanged };
}

describe("native delegation host", () => {
  it("issues the delegation server for a conductor and revokes it", async () => {
    const made = setup();
    await expect(made.port.mcpServers(agy(1))).resolves.toEqual([
      {
        name: "themis",
        command: "/app/themis",
        args: ["--delegate-mcp"],
        env: [{ name: "THEMIS_DELEGATE_SOCKET", value: "/tmp/s" }],
      },
    ]);
    expect(made.invokeNative).toHaveBeenCalledWith("delegate_issue", { sessionId: agy(1) });
    await made.host.revokeConductor!(agy(1));
    expect(made.invokeNative).toHaveBeenCalledWith("delegate_revoke", { sessionId: agy(1) });
    made.host.dispose();
    expect(registeredAcpDelegationPort()).toBeUndefined();
  });

  it("refuses an issued server it cannot read", async () => {
    const made = setup([], { invokeNative: async () => ({ command: "/app/themis" }) });
    await expect(made.port.mcpServers(agy(1))).rejects.toThrow("invalid");
  });

  it("offers only the agents that are wired", async () => {
    const made = setup();
    const listed = await made.host.agents();
    expect(listed.map((agent) => [agent.id, agent.available])).toEqual([
      ["claude", false],
      ["codex", false],
      ["antigravity", true],
      ["omp", false],
    ]);
    const wired = setup([], { terminal: fakeAdapter("terminal-"), omp: fakeAdapter("omp-") });
    expect((await wired.host.agents()).every((agent) => agent.available)).toBe(true);
  });

  it("starts an antigravity worker with its limits and routes other agents to their adapter", async () => {
    const terminal = fakeAdapter("terminal-");
    const made = setup([], {
      terminal,
      agentPreferences: async () => ({
        claude: { launch: { permissionMode: "bypassPermissions", effort: "high" } },
        antigravity: { launch: { permissionMode: "auto" } },
      }),
    });
    const worktree = { path: "/work/wt", branch: "b", sourceWorkspace: "/work/app", managed: true as const };
    const request = {
      delegationId: "dlg-1",
      conductorSessionId: agy(1),
      agent: "antigravity" as const,
      access: "write" as const,
      title: "fix",
      model: "gemini-4-neon",
      workspace: "/work/wt",
      worktree,
      permission: { args: [], rejectToolKinds: [] },
    };
    await made.host.createSession(request);
    expect(made.bridge.createSession).toHaveBeenCalledWith({
      runtime: "antigravity-acp",
      agentKind: "antigravity",
      workspace: "/work/wt",
      isolation: "workspace",
      title: "fix",
      launch: { model: "gemini-4-neon", permissionMode: "auto" },
      delegation: { access: "write", worktree },
    });
    await made.host.createSession({ ...request, agent: "codex" });
    expect(terminal.createSession).toHaveBeenLastCalledWith({ ...request, agent: "codex", launch: { model: "gemini-4-neon" } });
    await made.host.createSession({ ...request, agent: "claude", access: "read", effort: "max" });
    expect(terminal.createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ launch: { model: "gemini-4-neon", effort: "max", permissionMode: "bypassPermissions" } }),
    );
    const { model: _model, ...unnamed } = request;
    await made.host.createSession({ ...unnamed, agent: "claude" });
    expect(terminal.createSession).toHaveBeenLastCalledWith({
      ...unnamed,
      agent: "claude",
      launch: { effort: "high", permissionMode: "bypassPermissions" },
    });
    await made.host.createSession({ ...unnamed, agent: "claude", access: "read" });
    expect(terminal.createSession).toHaveBeenLastCalledWith({
      ...unnamed,
      agent: "claude",
      access: "read",
      launch: { effort: "high", permissionMode: "bypassPermissions" },
    });
    await expect(made.host.createSession({ ...request, agent: "omp" })).rejects.toThrow("omp");
    expect(made.bridge.createSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["completed", { type: "turn", outcome: "completed" }],
    ["cancelled", { type: "turn", outcome: "cancelled" }],
    ["max_tokens", { type: "turn", outcome: "limit" }],
    ["max_turn_requests", { type: "turn", outcome: "limit" }],
    ["refusal", { type: "turn", outcome: "failed", detail: "refusal" }],
    ["failed", { type: "turn", outcome: "failed", detail: "boom" }],
    ["exited", { type: "exited", exitCode: 1, resumable: true }],
  ] as const)("turns the ACP report %s into its signal", (outcome, signal) => {
    const made = setup();
    made.port.turnEnded({
      sessionId: agy(1),
      outcome,
      answer: "",
      ...(outcome === "failed" ? { detail: "boom" } : {}),
      ...(outcome === "exited" ? { exitCode: 1 } : {}),
    });
    expect(made.signals).toEqual([{ sessionId: agy(1), ...signal }]);
  });

  it("takes an ACP turn result from the report only and other turn results from events", () => {
    const made = setup([], { omp: fakeAdapter("omp-") });
    for (const sessionId of [agy(1), "omp-1"])
      made.bridge.emit({ type: "session.activity", sessionId, title: "t", unread: true, category: "completed" });
    made.bridge.emit({ type: "session.deleted", sessionId: agy(1) });
    expect(made.signals).toEqual([
      { type: "turn", sessionId: "omp-1", outcome: "completed" },
      { type: "deleted", sessionId: agy(1) },
    ]);
  });

  it("stops delivering signals after the listener leaves", () => {
    const made = setup();
    const seen: DelegationSignal[] = [];
    const leave = made.host.onSignal((signal) => seen.push(signal));
    leave();
    made.port.turnEnded({ sessionId: agy(1), outcome: "completed", answer: "" });
    made.bridge.emit({ type: "session.deleted", sessionId: agy(1) });
    expect(seen).toEqual([]);
  });

  it("reads the state of a conductor and of a worker from its row and last turn", async () => {
    const made = setup([row(agy(1), "idle", { mode: "plan" }), row(agy(2), "running")]);
    await expect(made.host.conductor(agy(1))).resolves.toEqual({ sessionId: agy(1), workspace: "/work/app", planMode: true });
    await expect(made.host.conductor(agy(9))).resolves.toBeUndefined();
    await expect(made.host.conductorState(agy(9))).resolves.toEqual({ activity: "gone", interrupted: false });
    await expect(made.host.inspect(agy(9))).resolves.toEqual({ activity: "missing" });
    await expect(made.host.inspect(agy(2))).resolves.toEqual({ activity: "working" });
    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "idle" });
    made.port.turnEnded({ sessionId: agy(1), outcome: "completed", answer: "" });
    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "idle", turnCompleted: true });
    await expect(made.host.conductorState(agy(1))).resolves.toEqual({ activity: "idle", interrupted: false });
    made.port.turnEnded({ sessionId: agy(1), outcome: "cancelled", answer: "" });
    await expect(made.host.conductorState(agy(1))).resolves.toEqual({ activity: "idle", interrupted: true });
    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "idle" });
  });

  it("recovers a completed ACP turn from the transcript after a restart", async () => {
    const made = setup([row(agy(1)), row(agy(2)), row(agy(3), "running")]);
    const asked = { kind: "message", role: "user", content: "task" } as TranscriptItem;
    const answered = { kind: "message", role: "assistant", content: "done" } as TranscriptItem;
    made.bridge.transcripts.set(agy(1), [asked, answered]);
    made.bridge.transcripts.set(agy(2), [asked, { ...answered, streaming: true } as TranscriptItem]);
    made.bridge.transcripts.set(agy(3), [asked, answered]);

    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "idle", turnCompleted: true });
    await expect(made.host.inspect(agy(2))).resolves.toEqual({ activity: "idle" });
    await expect(made.host.inspect(agy(3))).resolves.toEqual({ activity: "working" });

    made.port.turnEnded({ sessionId: agy(1), outcome: "cancelled", answer: "" });
    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "idle" });
  });

  it("gives the trimmed answer of an ACP turn when there is one", () => {
    expect(acpTurnAnswer({ sessionId: agy(1), outcome: "completed", answer: "  done \n" })).toBe("done");
    expect(acpTurnAnswer({ sessionId: agy(1), outcome: "completed", answer: "  " })).toBeUndefined();
  });

  it("confirms a stop at once only when nothing is running", async () => {
    const made = setup([row(agy(1), "idle"), row(agy(2), "running"), row(agy(3), "waiting")]);
    await expect(made.host.interrupt(agy(1))).resolves.toBe(true);
    expect(made.bridge.cancelRun).not.toHaveBeenCalled();
    await expect(made.host.interrupt(agy(2))).resolves.toBe(false);
    await expect(made.host.interrupt(agy(3))).resolves.toBe(false);
    expect(made.bridge.cancelRun.mock.calls).toEqual([[agy(2)], [agy(3)]]);
  });

  it("ends a session's own process when it has one, and cancels the turn when it has not", async () => {
    const stopSessionProcess = vi.fn(async (sessionId: string) => sessionId === agy(1));
    const made = setup([row(agy(1), "running"), row(agy(2), "running")]);
    Object.assign(made.bridge, { stopSessionProcess });
    await made.host.terminate(agy(1));
    expect(made.bridge.cancelRun).not.toHaveBeenCalled();
    await made.host.terminate(agy(2));
    expect(made.bridge.cancelRun.mock.calls).toEqual([[agy(2)]]);
    stopSessionProcess.mockRejectedValueOnce(new Error("종료를 확인하지 못했습니다"));
    await expect(made.host.terminate(agy(1))).rejects.toThrow("종료를 확인하지 못했습니다");
  });

  it("warns about an Antigravity worker only when its settings allow tools without asking", async () => {
    const made = setup();
    const answers = (permission: () => unknown) =>
      made.invokeNative.mockImplementation(async (command: string) =>
        command === "delegate_antigravity_tool_permission" ? permission() : undefined,
      );
    answers(() => "always-proceed");
    await expect(made.host.notice!("antigravity", "write")).resolves.toBe(DELEGATION_AGY_AUTO_NOTE);
    await expect(made.host.notice!("antigravity", "read")).resolves.toBe(DELEGATION_AGY_AUTO_READ_NOTE);
    expect(DELEGATION_AGY_AUTO_READ_NOTE).not.toBe(DELEGATION_AGY_AUTO_NOTE);
    await expect(made.host.notice!("claude", "write")).resolves.toBeUndefined();
    await expect(made.host.notice!("claude", "read")).resolves.toBeUndefined();
    answers(() => "request-review");
    await expect(made.host.notice!("antigravity", "write")).resolves.toBeUndefined();
    await expect(made.host.notice!("antigravity", "read")).resolves.toBeUndefined();
    answers(() => null);
    await expect(made.host.notice!("antigravity", "write")).resolves.toBeUndefined();
    await expect(made.host.notice!("antigravity", "read")).resolves.toBeUndefined();
    answers(() => {
      throw new Error("unreadable settings");
    });
    await expect(made.host.notice!("antigravity", "write")).resolves.toBe(DELEGATION_AGY_AUTO_NOTE);
    await expect(made.host.notice!("antigravity", "read")).resolves.toBe(DELEGATION_AGY_AUTO_READ_NOTE);
  });

  it("wakes a chat conductor only while its composer is surely empty", async () => {
    const made = setup([row(agy(1))]);
    for (const state of ["draft", "unknown"] as const) {
      made.composer.state = state;
      await expect(made.host.inputState(agy(1))).resolves.toBe(state);
      await expect(made.host.wake(agy(1), "done")).resolves.toBe("deferred");
    }
    expect(made.bridge.sendMessage).not.toHaveBeenCalled();
    made.composer.state = "empty";
    await expect(made.host.wake(agy(1), "done")).resolves.toBe("sent");
    expect(made.bridge.sendMessage).toHaveBeenCalledWith(agy(1), { text: "done", images: [], files: [] });
    made.bridge.sendMessage.mockRejectedValueOnce(new Error("no agent"));
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    await expect(made.host.wake(agy(1), "done")).resolves.toBe("failed");
  });

  it("never wakes a session no adapter owns", async () => {
    const made = setup([row("terminal-1")]);
    await expect(made.host.inputState("terminal-1")).resolves.toBe("unknown");
    await expect(made.host.wake("terminal-1", "done")).resolves.toBe("deferred");
    expect(made.bridge.sendMessage).not.toHaveBeenCalled();
  });

  it("reports the composer as unknown without a window, and as a draft when one is stored", () => {
    expect(composerInputState(agy(1))).toBe("unknown");
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
        key: () => null,
        length: 0,
      },
    });
    expect(composerInputState(agy(1))).toBe("empty");
    stored.set(
      `themis.composer.draft.${agy(1)}`,
      JSON.stringify({ version: 1, text: "half", pastes: [], attachments: [], savedAt: Date.now() }),
    );
    expect(composerInputState(agy(1))).toBe("draft");
  });

  it("confirms an ACP stop only once the turn has ended", async () => {
    const made = setup([row(agy(1), "idle")]);
    made.port.turnStarted!(agy(1));
    await expect(made.host.interrupt(agy(1))).resolves.toBe(false);
    await expect(made.host.terminate(agy(1))).rejects.toThrow("중단을 확인하지 못했습니다");
    const ending = made.host.terminate(agy(1));
    await vi.waitFor(() => expect(made.bridge.cancelRun).toHaveBeenCalledTimes(3), { interval: 1 });
    made.port.turnEnded({ sessionId: agy(1), outcome: "cancelled", answer: "" });
    await expect(ending).resolves.toBeUndefined();
    expect(made.bridge.cancelRun.mock.calls).toEqual([[agy(1)], [agy(1)], [agy(1)]]);
    await expect(made.host.terminate(agy(1))).resolves.toBeUndefined();
    await expect(made.host.interrupt(agy(1))).resolves.toBe(true);
    expect(made.bridge.cancelRun).toHaveBeenCalledTimes(3);
  });

  it("holds back an idle report while the ACP turn is still running", async () => {
    const made = setup([row(agy(1), "idle")]);
    const updated = (): void => made.bridge.emit({ type: "session.updated", session: row(agy(1), "idle") });
    made.port.turnStarted!(agy(1));
    updated();
    expect(made.signals).toEqual([]);
    await expect(made.host.conductorState(agy(1))).resolves.toEqual({ activity: "working", interrupted: false });
    await expect(made.host.inspect(agy(1))).resolves.toEqual({ activity: "working" });
    made.port.turnEnded({ sessionId: agy(1), outcome: "completed", answer: "" });
    updated();
    expect(made.signals.map((signal) => signal.type)).toEqual(["turn", "idle"]);
    await expect(made.host.conductorState(agy(1))).resolves.toEqual({ activity: "idle", interrupted: false });
  });

  it("forgets the running turn of a session that was deleted", async () => {
    const made = setup([row(agy(1), "idle")]);
    made.port.turnStarted!(agy(1));
    made.bridge.emit({ type: "session.deleted", sessionId: agy(1) });
    await expect(made.host.terminate(agy(1))).resolves.toBeUndefined();
    expect(made.bridge.cancelRun).not.toHaveBeenCalled();
  });

  it("cannot confirm a stop while the first message is still on its way", async () => {
    const made = setup([row(agy(1), "idle")]);
    let deliver!: (value: "prompt") => void;
    made.bridge.sendMessage.mockImplementationOnce(() => new Promise<"prompt">((resolve) => (deliver = resolve)));
    const sending = made.host.sendFirstMessage(agy(1), "go");
    await expect(made.host.terminate(agy(1))).rejects.toThrow("중단을 확인하지 못했습니다");
    deliver("prompt");
    await sending;
    await expect(made.host.terminate(agy(1))).resolves.toBeUndefined();
  });

  it("asks for another wake decision when a composer draft changes", () => {
    const made = setup();
    const seen: DelegationSignal[] = [];
    const leave = made.host.onSignal((signal) => seen.push(signal));
    made.draftChanged(agy(1));
    leave();
    made.draftChanged(agy(2));
    expect(seen).toEqual([{ type: "conductor", sessionId: agy(1) }]);
  });

  it("is not made unsure by another session's draft that is still being saved", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
        key: () => null,
        length: 0,
      },
    });
    draftSaver.save(agy(2), { text: "half", pastes: [], attachments: [] });
    expect(composerInputState(agy(1))).toBe("empty");
    expect(composerInputState(agy(2))).toBe("unknown");
    draftSaver.discard(agy(2));
    expect(composerInputState(agy(2))).toBe("empty");
  });

  describe("with the coordinator", () => {
    async function delegated() {
      const made = setup([row(agy(1))]);
      let id = 0;
      const coordinator = createDelegationCoordinator({
        host: made.host,
        readStore: async () => null,
        writeStore: async () => undefined,
        deleteStore: async () => undefined,
        dataDir: async () => "/data",
        newId: () => `dlg-${++id}`,
        sleep: (ms) => (ms === 15_000 ? new Promise<void>(() => undefined) : Promise.resolve()),
        wakeDelayMs: 60_000,
      });
      await coordinator.start();
      await coordinator.handle({
        sessionId: agy(1),
        requestId: "r1",
        tool: "delegate",
        args: { agent: "antigravity", task: "look", access: "read" },
      });
      await coordinator.idle();
      const worker = agy(5);
      expect(made.bridge.sendMessage).toHaveBeenCalledWith(worker, expect.objectContaining({ text: expect.stringContaining("look") }));
      made.bridge.transcripts.set(worker, [
        { id: "u", kind: "message", sessionId: worker, role: "user", content: "look", createdAt: "" },
        { id: "a", kind: "message", sessionId: worker, role: "assistant", content: "found it", createdAt: "" },
      ] as TranscriptItem[]);
      return { ...made, coordinator, worker };
    }

    it("completes a delegation from the ACP turn report with the worker's answer", async () => {
      const made = await delegated();
      made.bridge.emit({ type: "session.activity", sessionId: made.worker, title: "t", unread: true, category: "completed" });
      await made.coordinator.idle();
      expect(made.coordinator.list()[0]!.state).not.toBe("completed");
      made.port.turnEnded({ sessionId: made.worker, outcome: "completed", answer: "found it" });
      await made.coordinator.idle();
      expect(made.coordinator.list()[0]).toMatchObject({ state: "completed", answer: "found it" });
      made.coordinator.dispose();
    });

    it("reports unknown when the agent ignores the stop, and frees the place when the turn ends", async () => {
      const made = await delegated();
      made.port.turnStarted!(made.worker);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const id = made.coordinator.list()[0]!.id;
      const response = await made.coordinator.handle({ sessionId: agy(1), requestId: "r2", tool: "cancel", args: { id } });
      await made.coordinator.idle();
      expect(response).toMatchObject({ result: { state: "unknown", reason: expect.stringContaining("중단을 확인하지 못했습니다") } });
      expect(made.coordinator.list()[0]).toMatchObject({ unconfirmed: true });
      made.port.turnEnded({ sessionId: made.worker, outcome: "cancelled", answer: "" });
      await made.coordinator.idle();
      expect(made.coordinator.list()[0]!.unconfirmed).toBeUndefined();
      made.coordinator.dispose();
      vi.restoreAllMocks();
    });

    it("settles a cancel once when stopping the worker calls off the delivery of its task", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let callOff: (delivery: MessageDelivery) => void = () => undefined;
      const terminate = vi.fn(async () => {
        callOff({ kind: "not_executed", detail: "위임이 취소되어 작업을 보내지 않았습니다" });
        await new Promise((resolve) => setTimeout(resolve, 1));
      });
      const made = setup([row(agy(1))], { terminal: fakeAdapter("terminal-", { terminate }) });
      made.bridge.sendMessage.mockImplementationOnce(
        (() =>
          new Promise<MessageDelivery>((resolve) => {
            callOff = resolve;
          })) as unknown as typeof made.bridge.sendMessage,
      );
      const coordinator = createDelegationCoordinator({
        host: made.host,
        readStore: async () => null,
        writeStore: async () => undefined,
        deleteStore: async () => undefined,
        dataDir: async () => "/data",
        wakeDelayMs: 0,
      });
      const ask = (tool: string, args: unknown) =>
        coordinator.handle({ sessionId: agy(1), requestId: tool, tool, args }) as Promise<{ result: { id: string; state: string } }>;
      const { result } = await ask("delegate", { agent: "claude", task: "look", access: "read" });
      await vi.waitFor(() => expect(made.bridge.sendMessage).toHaveBeenCalled());
      expect((await ask("cancel", { id: result.id })).result.state).toBe("cancelled");
      expect(terminate).toHaveBeenCalledTimes(2);
      expect(coordinator.list()[0]).toMatchObject({ state: "cancelled", seq: 1 });
      expect(coordinator.list()[0]!.unconfirmed).toBeUndefined();
      expect(coordinator.unreceived(agy(1))).toEqual([]);
      coordinator.dispose();
      vi.restoreAllMocks();
    });

    it("does not wake a conductor the user stopped, even after the app restarts", async () => {
      const store = new Map<string, string>();
      const at = Date.now();
      store.set(
        "delegations.json",
        JSON.stringify({
          delegations: [
            {
              id: "dlg-1",
              requestId: "r",
              conductorSessionId: agy(1),
              agent: "claude",
              access: "read",
              title: "t",
              state: "completed",
              answer: "a",
              createdAt: at,
              updatedAt: at,
              activityAt: at,
              seq: 1,
              reportedSeq: 0,
            },
          ],
        }),
      );
      const start = () => {
        const made = setup([row(agy(1))]);
        const coordinator = createDelegationCoordinator({
          host: made.host,
          readStore: async (name) => store.get(name) ?? null,
          writeStore: async (name, content) => {
            store.set(name, content);
          },
          deleteStore: async () => undefined,
          dataDir: async () => "/data",
          sleep: async () => undefined,
        });
        return { ...made, coordinator };
      };
      const first = start();
      first.port.turnStarted!(agy(1));
      first.port.turnEnded({ sessionId: agy(1), outcome: "cancelled", answer: "" });
      await first.coordinator.start();
      await first.coordinator.idle();
      expect(first.bridge.sendMessage).not.toHaveBeenCalled();
      first.coordinator.dispose();
      first.host.dispose();

      const second = start();
      await second.coordinator.start();
      await second.coordinator.idle();
      expect(second.bridge.sendMessage).not.toHaveBeenCalled();

      second.port.turnStarted!(agy(1));
      second.bridge.emit({ type: "session.updated", session: row(agy(1), "running") });
      second.port.turnEnded({ sessionId: agy(1), outcome: "completed", answer: "ok" });
      await second.coordinator.idle();
      expect(second.bridge.sendMessage).toHaveBeenCalledTimes(1);
      second.coordinator.dispose();
    });

    it("fails a delegation whose turn stopped at a limit", async () => {
      const made = await delegated();
      made.port.turnEnded({ sessionId: made.worker, outcome: "max_tokens", answer: "half" });
      await made.coordinator.idle();
      expect(made.coordinator.list()[0]).toMatchObject({ state: "failed", reason: "limit_exceeded" });
      made.coordinator.dispose();
    });

    it("asks the session's own adapter whether it is missing, and git what is left of its worktree", async () => {
      const missing = vi.fn(async (sessionId: string) => sessionId === "terminal-gone");
      const gitRunner = vi.fn(async (_cwd: string, args: readonly string[]) =>
        args[0] === "for-each-ref" ? "refs/heads/themis/delegate-dlg-1\n" : "",
      );
      const host = createNativeDelegationHost({
        bridge: { onEvent: () => () => undefined } as never,
        terminal: { owns: (sessionId: string) => sessionId.startsWith("terminal-"), missing } as never,
        gitRunner,
        invokeNative: async () => ({}),
      });
      expect(await host.sessionMissing!("terminal-gone")).toBe(true);
      expect(await host.sessionMissing!("terminal-1")).toBe(false);
      expect(await host.sessionMissing!("unowned")).toBe(false);
      expect(missing).toHaveBeenCalledTimes(2);
      const proof = {
        id: "dlg-1",
        workspace: "/repo.gajae-worktrees/delegate-dlg-1",
        repository: "/repo",
        branch: "themis/delegate-dlg-1",
        baseCommit: "aaa",
      };
      expect(await host.worktreeRemains!(proof)).toBe(true);
      host.dispose();
    });

    it("removes a worker's worktree on its own and deletes the session without asking about it", async () => {
      const worktree = {
        sourceWorkspace: "/repo",
        path: "/repo.gajae-worktrees/delegate-dlg-1",
        branch: "themis/delegate-dlg-1",
        managed: true as const,
        createdBranch: true,
      };
      const deleteSession = vi.fn(async () => ({}));
      const preset = vi.fn();
      const stopSessionTerminals = vi.fn(async (_sessionId: string) => undefined);
      const removeDelegation = vi.fn(async (..._args: unknown[]) => "missing" as const);
      const host = createNativeDelegationHost({
        bridge: {
          listSessions: async () => [{ ...row("terminal-1"), workspace: worktree.path, worktree }],
          createSession: async () => row("terminal-1"),
          sendMessage: async () => "prompt",
          cancelRun: async () => undefined,
          getTranscript: async () => [],
          onEvent: () => () => undefined,
          deleteSession,
          stopSessionTerminals,
        },
        omp: {
          owns: () => false,
          available: async () => ({ available: false }),
          createSession: async () => ({ sessionId: "omp-1" }),
          interrupt: async () => true,
          terminate: async () => undefined,
          inspect: async () => ({ activity: "idle" }),
          interrupted: () => false,
          inputState: async () => "empty",
          wake: async () => "sent",
          onSignal: () => () => undefined,
        },
        worktrees: { preset, removeDelegation },
        invokeNative: async () => ({}),
      });
      const proof = {
        id: "dlg-1",
        workspace: worktree.path,
        repository: "/repo",
        branch: worktree.branch,
        baseCommit: "aaa",
      };
      expect(await host.removeWorktree!("terminal-1", proof, "lossless")).toBe("missing");
      expect(removeDelegation).toHaveBeenCalledWith("terminal-1", expect.any(Function));
      expect(stopSessionTerminals).not.toHaveBeenCalled();
      expect(deleteSession).not.toHaveBeenCalled();
      await host.removeSession!("terminal-1");
      expect(preset).toHaveBeenCalledWith("terminal-1", undefined);
      expect(deleteSession).toHaveBeenCalledWith("terminal-1");
      const chat = "agy-00000000-0000-4000-8000-000000000001";
      await host.removeWorktree!(chat, proof, "lossless");
      expect(stopSessionTerminals).toHaveBeenCalledWith(chat);
      expect(stopSessionTerminals.mock.invocationCallOrder[0]!).toBeLessThan(removeDelegation.mock.invocationCallOrder[1]!);
      expect(await host.release!(chat)).toBeUndefined();
      host.dispose();
    });
  });
});
