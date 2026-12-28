import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc";
import { TerminalAgentController, type TerminalAgentControllerOptions } from "./terminal-agent-controller";
import { createTerminalDelegationAdapter } from "./terminal-delegation";
import { renderScreenLines } from "./terminal-screen";

const wasmPath = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string) =>
    new Response(readFileSync(fileURLToPath(url)), { headers: { "Content-Type": "application/wasm" } }),
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
});

const fixtureData = (name: string) => readFileSync(`src/native/__fixtures__/trust-screens/${name}.raw`, "utf8");

type Records = Array<TerminalSessionRecord & Record<string, unknown>>;

const record = (agentKind: "claude" | "codex", workspace: string, id = "terminal-a") => ({
  id,
  title: agentKind,
  workspace,
  createdAt: "2026-11-24T06:23:32.153Z",
  agentKind,
});

const CURSOR = { claude: "❯", codex: "›" } as const;

function fakeTui(agent: "claude" | "codex", workspace: string) {
  const state = {
    open: true,
    selected: agent === "claude" ? "other" : "trust",
    path: workspace,
    root: undefined as string | undefined,
    extra: undefined as string[] | undefined,
    generation: 1,
    output: 10,
    input: 0,
    keys: [] as string[],
  };
  const mark = (on: boolean) => (on ? CURSOR[agent] : " ");
  const lines = (): string[] => {
    if (state.extra) return state.extra;
    if (!state.open) return [" Welcome", "", " ? for shortcuts"];
    const root = state.root;
    if (agent === "claude")
      return [
        root ? " Trust this repository?" : " Trust this folder?",
        "",
        ` ${root ?? state.path}`,
        ...(root && root !== state.path ? [` Opened from ${state.path}`] : []),
        "",
        " Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions",
        "",
        ` ${mark(state.selected === "other")} No, exit`,
        ` ${mark(state.selected === "trust")} Yes, I trust this ${root ? "repository" : "folder"}`,
        "",
        " enter to confirm · esc to cancel",
      ];
    return [
      "  Folder access",
      `  ${state.path}`,
      "",
      ...(root && root !== state.path
        ? ["  Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:", `  ${root}`, ""]
        : []),
      "  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.",
      "",
      `${mark(state.selected === "trust")} 1. Trust and continue`,
      `${mark(state.selected === "other")} 2. Back to Agent Command Center`,
      "",
      "  enter continue · esc back · ⌃c quit",
    ];
  };
  const apply = (data: string) => {
    state.keys.push(data);
    state.input += 1;
    state.output += 1;
    if (data === "\x1b[B") state.selected = agent === "claude" ? "trust" : "other";
    if (data === "\x1b[A") state.selected = agent === "claude" ? "other" : "trust";
    if (data === "\r") state.open = false;
  };
  const tui = { state, lines, press: apply };
  return tui;
}

function fixture(records: Records, overrides: Partial<TerminalAgentControllerOptions> = {}) {
  const events: AgentEvent[] = [];
  const sends: string[] = [];
  let hookHandler: ((payload: unknown) => void) | undefined;
  const tui = fakeTui(records[0]!.agentKind as "claude" | "codex", records[0]!.workspace);
  const killed: string[] = [];
  const running = new Set<string>();
  const options = {
    get: (sessionId: string) => records.find((entry) => entry.id === sessionId),
    list: () => records,
    reportAgentSession: () => undefined,
    detect: async (kind: string) => ({ id: kind, name: kind, installed: true, binary: `/bin/${kind}`, version: "2.1.400" }),
    writeTerminal: async () => undefined,
    sendTerminal: async (_sessionId: string, text: string) => {
      sends.push(text);
    },
    killTerminal: async (sessionId: string) => {
      killed.push(sessionId);
    },
    listTerminals: async () =>
      records
        .filter((entry) => running.has(entry.id))
        .map((entry) => ({
          id: entry.id,
          generation: tui.state.generation,
          running: !killed.includes(entry.id),
          input: { seq: tui.state.input, submitSeq: 0 },
        })),
    startHooks: async () => ({ claudeSettingsPath: "/hooks/claude-settings.json", ompExtensionPath: "/hooks/omp.js" }),
    replyHook: async () => undefined,
    listenHooks: async (handler: (payload: unknown) => void) => {
      hookHandler = handler;
      return () => undefined;
    },
    readTranscript: async () => undefined,
    git: {},
    confirm: async () => true,
    newRef: () => "ref-new",
    log: () => undefined,
    screenSettleMs: 5,
    dialogSteadyMs: 20,
    coversHome: async () => false,
    readScreen: async () => ({ lines: tui.lines(), generation: tui.state.generation, outputSeq: tui.state.output }),
    confirmTerminal: async (_sessionId: string, data: string, expect: { generation: number; seq: number; output: number }) => {
      if (expect.generation !== tui.state.generation || expect.seq !== tui.state.input || expect.output !== tui.state.output)
        return false;
      tui.press(data);
      return true;
    },
    ...overrides,
  } as unknown as TerminalAgentControllerOptions;
  let controller!: TerminalAgentController;
  const launch = async (sessionId = "terminal-a") => {
    const entry = records.find((candidate) => candidate.id === sessionId)!;
    const plan = await controller.prepareLaunch(entry);
    running.add(sessionId);
    controller.observeStart(sessionId, { generation: tui.state.generation, attached: false }, plan);
  };
  controller = new TerminalAgentController({
    ...options,
    startTerminal: overrides.startTerminal ?? (async (entry) => launch(entry.id)),
  });
  controller.onEvent((event) => events.push(event));
  const output = (data = "frame", sessionId = "terminal-a") =>
    controller.observeTerminalEvent({ kind: "output", id: sessionId, generation: tui.state.generation, data });
  const hook = (event: string, sessionId = "terminal-a", payload: Record<string, unknown> = {}) =>
    hookHandler?.({ kind: "hook", event, session: sessionId, payload });
  const codexBlocked = (sessionId = "terminal-a") =>
    output("\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/trust\x1b\\", sessionId);
  const codexCleared = (sessionId = "terminal-a") =>
    output("\x1b]7501;state=clear:id=startup/trust\x1b\\\x1b]7501;state=idle:app=codex\x1b\\", sessionId);
  const row = (sessionId = "terminal-a"): AgentSession => controller.row(records.find((entry) => entry.id === sessionId)!);
  return { controller, events, sends, tui, killed, launch, output, hook, codexBlocked, codexCleared, row };
}

const activities = (events: AgentEvent[], category: string) =>
  events.filter((event) => event.type === "session.activity" && event.category === category);

const prompted = async (f: ReturnType<typeof fixture>, sessionId = "terminal-a") => {
  f.output("frame", sessionId);
  return vi.waitFor(() => {
    const prompt = f.row(sessionId).trustPrompt;
    expect(prompt).toBeDefined();
    return prompt!;
  });
};

const waiting = async (
  agent: "claude" | "codex",
  overrides: Partial<TerminalAgentControllerOptions> = {},
  extra: Record<string, unknown> = {},
) => {
  const f = fixture([{ ...record(agent, "/work"), ...extra }], overrides);
  await f.controller.start();
  await f.controller.startInBackground("terminal-a");
  if (agent === "codex") f.codexBlocked();
  return f;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("a terminal started for a phone", () => {
  it("is starting until the agent first reports", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const f = fixture([record("claude", "/work")], {
      startTerminal: async () => {
        await held;
        await f.launch();
      },
    });
    await f.controller.start();
    const starting = f.controller.startInBackground("terminal-a");
    expect(f.row()).toMatchObject({ terminalStartup: "starting", capabilities: { send: false } });
    release();
    await starting;
    expect(f.row().terminalStartup).toBe("starting");
    f.tui.state.extra = [""];
    f.hook("SessionStart");
    expect(f.row()).toMatchObject({ capabilities: { send: true } });
    expect(f.row()).not.toHaveProperty("terminalStartup");
    expect(f.events.some((event) => event.type === "session.updated" && event.session.terminalStartup === "starting")).toBe(true);
  });

  it("is not called starting for ever when nothing reports", async () => {
    vi.useFakeTimers();
    const f = fixture([record("claude", "/work")], { startupWindowMs: 1_000 });
    f.tui.state.extra = [""];
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    expect(f.row().terminalStartup).toBe("starting");
    const seen = f.events.length;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(f.row()).not.toHaveProperty("terminalStartup");
    expect(f.events.slice(seen).some((event) => event.type === "session.updated")).toBe(true);
  });

  it("says an answer is needed on the Mac when the agent stops at a startup question", async () => {
    const f = fixture([record("claude", "/work")], {
      readScreen: async () => ({
        lines: await renderScreenLines(fixtureData("claude-2.1.358-onboarding"), 120, 30, wasmPath),
        generation: 1,
        outputSeq: 1,
      }),
    });
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    f.output();
    await vi.waitFor(() => expect(f.row().terminalStartup).toBe("needs-answer"));
    expect(f.row()).not.toHaveProperty("trustPrompt");
  });

  it("says the same while Codex reports a startup dialog of its own", async () => {
    const f = fixture([record("codex", "/work")]);
    f.tui.state.extra = ["  Hooks need review", "› 1. Review hooks", "  enter continue · esc back"];
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    f.output("\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/hooks\x1b\\");
    expect(f.row().terminalStartup).toBe("needs-answer");
  });

  it("shows a start that failed as failed, without a word of the error", async () => {
    const f = fixture([record("claude", "/work")], {
      startTerminal: async () => {
        throw new Error("spawn /bin/claude --api-key sk-secret-token ANTHROPIC_API_KEY=abc failed");
      },
    });
    await f.controller.start();
    await expect(f.controller.startInBackground("terminal-a")).rejects.toThrow("spawn");
    expect(f.row()).toMatchObject({ terminalStartup: "failed", status: "failed", capabilities: { send: false } });
    expect(activities(f.events, "failed")).toHaveLength(1);
    expect(JSON.stringify([f.events, f.row()])).not.toMatch(/sk-secret|ANTHROPIC|api-key|spawn/u);
  });

  it("counts an agent that dies before its first report as a failed start, not one that ran", async () => {
    const f = fixture([record("claude", "/work")]);
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 1, exitCode: 1 });
    expect(f.row()).toMatchObject({ terminalStartup: "failed", status: "failed" });
    f.tui.state.generation = 2;
    await f.launch();
    expect(f.row().terminalStartup).toBe("starting");
    f.hook("SessionStart");
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 2, exitCode: 1 });
    expect(f.row().status).toBe("failed");
    expect(f.row()).not.toHaveProperty("terminalStartup");
  });
});

describe("the trust screen as a card", () => {
  it.each(["claude", "codex"] as const)("shows the folder the Mac started %s in, and waits", async (agent) => {
    const f = await waiting(agent);
    const prompt = await prompted(f);
    expect(prompt.path).toBe("/work");
    expect(f.row()).toMatchObject({ status: "waiting", terminalStartup: "needs-answer", capabilities: { send: false } });
    f.output();
    await settle();
    expect(f.row().trustPrompt!.id).toBe(prompt.id);
    expect(activities(f.events, "permission")).toHaveLength(1);
    expect(f.tui.state.keys).toEqual([]);
  });

  it("makes no card when the screen names another folder", async () => {
    const f = await waiting("claude");
    f.tui.state.path = "/work-elsewhere";
    f.output();
    await settle();
    expect(f.row().terminalStartup).toBe("needs-answer");
    expect(f.row()).not.toHaveProperty("trustPrompt");
    await expect(f.controller.answerTrust("terminal-a", "guess", "trust")).resolves.toBe("stale");
    expect(f.tui.state.keys).toEqual([]);
  });

  it("moves Claude to Yes, looks again, then presses Enter", async () => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("trusted");
    expect(f.tui.state.keys).toEqual(["\x1b[B", "\r"]);
    expect(f.row()).not.toHaveProperty("trustPrompt");
  });

  it("presses only Enter for Codex, which selects trust itself", async () => {
    const f = await waiting("codex");
    const { id } = await prompted(f);
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("trusted");
    expect(f.tui.state.keys).toEqual(["\r"]);
  });

  it("applies one answer to one card, however often it is sent", async () => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    await expect(f.controller.answerTrust("terminal-a", "another", "trust")).resolves.toBe("stale");
    const both = await Promise.all([
      f.controller.answerTrust("terminal-a", id, "trust"),
      f.controller.answerTrust("terminal-a", id, "trust"),
    ]);
    expect(both).toEqual(["trusted", "stale"]);
    await expect(f.controller.answerTrust("terminal-a", id, "cancel")).resolves.toBe("stale");
    expect(f.tui.state.keys).toEqual(["\x1b[B", "\r"]);
    expect(f.killed).toEqual([]);
  });

  it("drops the card when the Mac answers first", async () => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    f.tui.state.open = false;
    f.tui.state.input += 1;
    f.output();
    await vi.waitFor(() => expect(f.row().trustPrompt).toBeUndefined());
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("stale");
    expect(f.tui.state.keys).toEqual([]);
  });

  it.each(["trust", "cancel"] as const)("does nothing on a late %s when the screen has already gone", async (decision) => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    f.tui.state.open = false;
    await expect(f.controller.answerTrust("terminal-a", id, decision)).resolves.toBe("stale");
    expect(f.tui.state.keys).toEqual([]);
    expect(f.killed).toEqual([]);
  });

  it.each([
    ["another question took its place", ["  Hooks need review", "› 1. Trust all and continue", "  enter continue · esc back"]],
    ["no choice is marked", [" Trust this folder?", " /work", " Files here can run code without asking.", "   No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"]],
  ])("presses nothing and sends the phone to the Mac when %s", async (_why, screen) => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    f.tui.state.extra = screen;
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("answer-on-host");
    expect(f.tui.state.keys).toEqual([]);
    expect(f.row().terminalStartup).toBe("needs-answer");
    expect(f.row()).not.toHaveProperty("trustPrompt");
  });

  it("presses nothing when the Mac types between the look and the key", async () => {
    let tried = 0;
    const f = await waiting("claude", {
      confirmTerminal: async () => {
        tried += 1;
        return false;
      },
    });
    const { id } = await prompted(f);
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("answer-on-host");
    expect(tried).toBeLessThanOrEqual(3);
    expect(f.tui.state.keys).toEqual([]);
  });

  it("never offers the card again for a screen it could not answer", async () => {
    const f = await waiting("claude", { confirmTerminal: async () => false });
    const { id } = await prompted(f);
    await f.controller.answerTrust("terminal-a", id, "trust");
    f.output();
    await settle();
    expect(f.row()).not.toHaveProperty("trustPrompt");
    expect(f.row().terminalStartup).toBe("needs-answer");
  });
});

describe("what happens to the first request", () => {
  const eager = { readiness: { pollMs: 5 } } as Partial<TerminalAgentControllerOptions>;

  it.each(["claude", "codex"] as const)("reaches %s exactly once, after the folder is trusted", async (agent) => {
    const f = await waiting(agent, eager);
    const delivery = f.controller.sendWhenReady("terminal-a", "hello");
    const { id } = await prompted(f);
    await settle();
    expect(f.sends).toEqual([]);
    await f.controller.answerTrust("terminal-a", id, "trust");
    if (agent === "codex") f.codexCleared();
    else f.hook("SessionStart");
    await expect(delivery).resolves.toBe("prompt");
    await settle();
    expect(f.sends).toEqual(["hello"]);
  });

  it.each(["claude", "codex"] as const)("is never sent to %s when the phone cancels", async (agent) => {
    const f = await waiting(agent, eager);
    let held = 0;
    const delivery = f.controller.sendWhenReady("terminal-a", "hello");
    const { id } = await prompted(f);
    f.controller.holdFirstMessage("terminal-a", async () => {
      held += 1;
      return "prompt";
    });
    await expect(f.controller.answerTrust("terminal-a", id, "cancel")).resolves.toBe("cancelled");
    await expect(delivery).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.killed).toEqual(["terminal-a"]);
    expect(f.tui.state.keys).toEqual([]);
    expect(f.sends).toEqual([]);
    expect(held).toBe(0);
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 1, exitCode: 137, signal: 9 });
    expect(f.row()).toMatchObject({ terminalStartup: "cancelled", capabilities: { send: false } });
    expect(f.row()).not.toHaveProperty("trustPrompt");
    expect(activities(f.events, "failed")).toHaveLength(0);
  });
});

describe("a delegated worker at the trust screen", () => {
  it("is answered by the phone's card, never by the conductor's own request, and then gets its task once", async () => {
    const f = fixture([{ ...record("claude", "/work"), delegation: { access: "write" } }]);
    await f.controller.start();
    const needs: string[] = [];
    const adapter = createTerminalDelegationAdapter({
      terminal: {
        agents: f.controller,
        createSession: async () => f.row(),
        getTranscript: async () => [],
        findAgent: async (kind) => ({ id: kind, name: kind, installed: false }),
      },
      timing: { pollMs: 5, startupNoticeMs: 10, acceptMs: 60_000 },
      log: () => undefined,
    });
    adapter.onSignal((signal) => {
      if (signal.type === "needs_user") needs.push(signal.sessionId);
    });
    await adapter.createSession({ agent: "claude", title: "task", workspace: "/work", access: "write" } as never);
    const delivery = f.controller.sendMessage("terminal-a", { text: "do it", images: [], files: [] });
    await vi.waitFor(() => expect(needs).toHaveLength(1));
    const { id } = await prompted(f);
    expect(f.tui.state.keys).toEqual([]);
    expect(f.sends).toEqual([]);
    expect(Object.keys(adapter).filter((name) => /trust|key|write/iu.test(name))).toEqual([]);
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("trusted");
    f.hook("SessionStart");
    await expect(delivery).resolves.toBe("prompt");
    await settle();
    expect(f.sends).toEqual(["do it"]);
  });
});

describe("answering when the screen is not what it was", () => {
  it("counts trust as given when another question follows it", async () => {
    const f = await waiting("codex");
    const { id } = await prompted(f);
    const press = f.tui.press;
    f.tui.press = (data: string) => {
      press(data);
      f.tui.state.extra = ["  Hooks need review", "› 1. Trust all and continue", "  enter continue · esc back"];
    };
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("trusted");
    expect(f.tui.state.keys).toEqual(["\r"]);
  });

  it("never presses Enter while the choice has not moved", async () => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    f.tui.press = (data: string) => {
      f.tui.state.keys.push(data);
    };
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("answer-on-host");
    expect(f.tui.state.keys).toEqual(["\x1b[B"]);
  });

  it("still refuses a Codex request when its trust screen cannot be read", async () => {
    const f = await waiting("codex", { readiness: { pollMs: 5 } } as Partial<TerminalAgentControllerOptions>);
    f.tui.state.extra = ["Do you trust this folder?"];
    await expect(f.controller.sendWhenReady("terminal-a", "hello")).resolves.toEqual({
      kind: "not_executed",
      detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
    });
    expect(f.sends).toEqual([]);
    expect(f.tui.state.keys).toEqual([]);
  });
});

describe("a redraw that is only half there", () => {
  it("waits for the moved choice to be drawn before pressing Enter", async () => {
    const f = await waiting("claude");
    const { id } = await prompted(f);
    const press = f.tui.press;
    f.tui.press = (data: string) => {
      press(data);
      if (data !== "\x1b[B") return;
      f.tui.state.extra = [""];
      setTimeout(() => {
        f.tui.state.extra = undefined;
        f.tui.state.output += 1;
      }, 25);
    };
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("trusted");
    expect(f.tui.state.keys).toEqual(["\x1b[B", "\r"]);
  });
});

describe("a trust screen that covers a whole repository", () => {
  const WORKTREE = "/repo.gajae-worktrees/fix";
  const commonDir = vi.fn(async () => "/repo/.git\n");
  const inWorktree = async (
    agent: "claude" | "codex",
    git: Record<string, unknown> = { commonDir },
    root = "/repo",
  ) => {
    const f = fixture([record(agent, WORKTREE)], { git: git as never });
    f.tui.state.root = root;
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    if (agent === "codex") f.codexBlocked();
    return f;
  };

  it.each(["claude", "codex"] as const)("shows %s's repository root and worktree, and trusts it from the phone", async (agent) => {
    const f = await inWorktree(agent);
    const prompt = await prompted(f);
    expect(prompt).toMatchObject({ path: "/repo", repository: true, workspace: WORKTREE });
    expect(commonDir).toHaveBeenCalledWith(WORKTREE);
    await expect(f.controller.answerTrust("terminal-a", prompt.id, "trust")).resolves.toBe("trusted");
    expect(f.tui.state.keys.at(-1)).toBe("\r");
  });

  it.each([
    ["git names another repository", { commonDir: async () => "/elsewhere/.git\n" }],
    ["git cannot say", { commonDir: async () => Promise.reject(new Error("not a git repository")) }],
    ["the Mac has no way to ask git", {}],
  ])("makes no card when %s", async (_why, git) => {
    const f = await inWorktree("claude", git);
    f.output();
    await settle();
    expect(f.row().terminalStartup).toBe("needs-answer");
    expect(f.row()).not.toHaveProperty("trustPrompt");
    expect(f.tui.state.keys).toEqual([]);
  });

  it("presses nothing when the screen names another repository than the card did", async () => {
    let root = "/repo";
    const f = await inWorktree("claude", { commonDir: async () => `${root}/.git\n` });
    const { id } = await prompted(f);
    root = "/other";
    f.tui.state.root = "/other";
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("answer-on-host");
    expect(f.tui.state.keys).toEqual([]);
  });
});

describe("Codex's own word about what it is asking", () => {
  const report = (id: string) => `\x1b]7501;state=blocked:app=codex:kind=permission:id=${id}\x1b\\`;

  it("makes no card while Codex says it is asking about hooks", async () => {
    const f = fixture([record("codex", "/work")]);
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    f.output(report("startup/hooks"));
    await settle();
    expect(f.row().terminalStartup).toBe("needs-answer");
    expect(f.row()).not.toHaveProperty("trustPrompt");
    expect(f.tui.state.keys).toEqual([]);
  });

  it("refuses the answer once Codex says it has moved on to hooks", async () => {
    const f = await waiting("codex");
    const { id } = await prompted(f);
    f.output(report("startup/hooks"));
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.not.toBe("trusted");
    expect(f.tui.state.keys).toEqual([]);
    await vi.waitFor(() => expect(f.row()).not.toHaveProperty("trustPrompt"));
  });
});

describe("a Codex that never says its trust screen is gone", () => {
  const timed = async (clock: { now: number }) => {
    const f = await waiting("codex", { now: () => clock.now, startupWindowMs: 60_000 });
    const prompt = await prompted(f);
    return { f, prompt };
  };

  it.each(["the phone", "the Mac"])("stops calling it starting after a minute when %s answered", async (who) => {
    const clock = { now: 1_000_000 };
    const { f, prompt } = await timed(clock);
    clock.now += 10 * 60_000;
    if (who === "the phone") await f.controller.answerTrust("terminal-a", prompt.id, "trust");
    else {
      f.tui.state.open = false;
      f.tui.state.input += 1;
      f.output();
    }
    await vi.waitFor(() => expect(f.row()).not.toHaveProperty("trustPrompt"));
    expect(f.row().terminalStartup).toBe("starting");
    clock.now += 60_000;
    expect(f.row().terminalStartup).toBe("needs-answer");
  });

  it("tells the phone when the minute is up", async () => {
    vi.useFakeTimers();
    const f = await waiting("codex", { startupWindowMs: 1_000 });
    f.output();
    await vi.advanceTimersByTimeAsync(20);
    expect(f.row().trustPrompt).toBeDefined();
    f.tui.state.open = false;
    f.output();
    await vi.advanceTimersByTimeAsync(20);
    expect(f.row().terminalStartup).toBe("starting");
    const before = f.events.length;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(f.events.slice(before).at(-1)).toMatchObject({ type: "session.updated", session: { terminalStartup: "needs-answer" } });
  });
});

describe("a start that was reported failed and then turned out to run", () => {
  const failed = async () => {
    const f = fixture([record("claude", "/work")], {
      startTerminal: async () => {
        throw new Error("terminal response read failed: timed out");
      },
    });
    await f.controller.start();
    await f.controller.startInBackground("terminal-a").catch(() => undefined);
    expect(f.row()).toMatchObject({ status: "failed", terminalStartup: "failed" });
    return f;
  };
  const lastRow = (f: Awaited<ReturnType<typeof failed>>) =>
    f.events.flatMap((event) => (event.type === "session.updated" ? [event.session] : [])).at(-1)!;

  it("stops saying so when the Mac attaches to the running terminal", async () => {
    const f = await failed();
    f.controller.observeStart("terminal-a", { generation: 1, attached: true });
    expect(f.row().terminalStartup).not.toBe("failed");
    expect(f.row().status).not.toBe("failed");
    expect(lastRow(f).terminalStartup).not.toBe("failed");
  });

  it("stops saying so when the agent first reports", async () => {
    const f = await failed();
    f.hook("SessionStart");
    expect(f.row().terminalStartup).toBeUndefined();
    expect(lastRow(f)).not.toHaveProperty("terminalStartup");
  });

  it("keeps saying so for a terminal that had already ended", async () => {
    const f = await failed();
    f.controller.observeStart("terminal-a", { generation: 1, attached: true, exitCode: 1 });
    expect(f.row().terminalStartup).toBe("failed");
  });
});

const HOME = "/Users/me";
const holdsHome = async (path: string) => path === HOME || HOME.startsWith(path.endsWith("/") ? path : `${path}/`);

describe("a trust target that is the home folder or holds it", () => {
  const asking = async (
    agent: "claude" | "codex",
    workspace: string,
    overrides: Partial<TerminalAgentControllerOptions>,
    root?: string,
  ) => {
    const f = fixture([record(agent, workspace)], {
      git: { commonDir: async () => `${root ?? workspace}/.git\n` } as never,
      ...overrides,
    });
    f.tui.state.root = root;
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    if (agent === "codex") f.codexBlocked();
    f.output();
    await settle();
    return f;
  };
  const noCard = (f: ReturnType<typeof fixture>) => {
    expect(f.row().terminalStartup).toBe("needs-answer");
    expect(f.row()).not.toHaveProperty("trustPrompt");
    expect(f.tui.state.keys).toEqual([]);
  };

  it.each([
    ["claude", "the home folder", HOME, undefined],
    ["codex", "a folder above home", "/Users", undefined],
    ["claude", "a repository rooted at home", `${HOME}/work/app`, HOME],
    ["codex", "a repository rooted at home", `${HOME}/work/app`, HOME],
  ] as const)("makes no card for %s when it would trust %s", async (agent, _what, workspace, root) => {
    const coversHome = vi.fn(holdsHome);
    const f = await asking(agent, workspace, { coversHome }, root);
    noCard(f);
    expect(coversHome).toHaveBeenCalledWith(root ?? workspace);
  });

  it.each([
    ["the Mac does not know home", { coversHome: async () => undefined }],
    ["asking fails", { coversHome: async () => Promise.reject(new Error("no host")) }],
    ["there is no way to ask", { coversHome: undefined }],
  ])("makes no card when %s", async (_why, overrides) => {
    noCard(await asking("claude", "/work", overrides));
  });

  it("asks again when the answer is applied", async () => {
    let covers = false;
    const f = await waiting("claude", { coversHome: async () => covers });
    const { id } = await prompted(f);
    covers = true;
    await expect(f.controller.answerTrust("terminal-a", id, "trust")).resolves.toBe("answer-on-host");
    expect(f.tui.state.keys).toEqual([]);
  });
});

describe("a startup question the phone cannot answer", () => {
  const question = (title: string, cursor: 1 | 2 = 1) => [
    ` ${title}`,
    "",
    ` ${cursor === 1 ? "❯" : " "} 1. Dark mode`,
    ` ${cursor === 2 ? "❯" : " "} 2. Light mode`,
    "",
    " Enter to confirm · Esc to cancel",
  ];
  const FIRST = "Choose the text style that looks best with your terminal";
  const notices = (f: ReturnType<typeof fixture>) => activities(f.events, "permission");
  const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
  const draw = (f: ReturnType<typeof fixture>, lines: string[]) => {
    f.tui.state.extra = lines;
    f.tui.state.output += 1;
    f.output();
  };
  const stuck = async (agent: "claude" | "codex", overrides: Partial<TerminalAgentControllerOptions> = {}) => {
    const f = fixture([record(agent, "/work")], overrides);
    f.tui.state.extra = ["loading"];
    await f.controller.start();
    await f.controller.startInBackground("terminal-a");
    return f;
  };

  it.each(["claude", "codex"] as const)("tells the phone once that %s needs an answer on the Mac", async (agent) => {
    const f = await stuck(agent);
    draw(f, question(FIRST));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    expect(f.row()).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" });
    expect(f.row()).not.toHaveProperty("trustPrompt");
    draw(f, question(FIRST, 2));
    await pause();
    draw(f, question(FIRST));
    await pause();
    expect(notices(f)).toHaveLength(1);
    expect(f.tui.state.keys).toEqual([]);
  });

  it("does not tell again when the same question flickers", async () => {
    const f = await stuck("claude");
    draw(f, question(FIRST));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    draw(f, [""]);
    await pause();
    draw(f, question(FIRST));
    await pause();
    expect(notices(f)).toHaveLength(1);
  });

  it("tells again for the next question", async () => {
    const f = await stuck("claude");
    draw(f, question(FIRST));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    draw(f, question("New MCP server found in this project"));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(2));
  });

  it("says nothing about a question that is gone before it settles", async () => {
    const f = await stuck("claude", { dialogSteadyMs: 150 });
    draw(f, question(FIRST));
    await pause(40);
    expect(f.row().status).not.toBe("waiting");
    draw(f, [" Welcome back"]);
    await pause(220);
    expect(notices(f)).toHaveLength(0);
    expect(f.row().status).not.toBe("waiting");
  });

  it("says nothing about a screen it cannot tell is a question, and stops calling it starting in time", async () => {
    const clock = { now: 1_000_000 };
    const f = await stuck("claude", { now: () => clock.now, startupWindowMs: 60_000 });
    draw(f, [" Do something with your terminal"]);
    await pause();
    expect(notices(f)).toHaveLength(0);
    expect(f.row().terminalStartup).toBe("starting");
    clock.now += 60_000;
    expect(f.row().terminalStartup).toBeUndefined();
  });

  it("tells once about a trust screen it will not put on a card", async () => {
    const f = await waiting("claude", { coversHome: async () => true });
    f.output();
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    expect(f.row()).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" });
    await pause();
    expect(notices(f)).toHaveLength(1);
  });

  it("does not tell a second time when a card falls back to the Mac", async () => {
    const f = await waiting("claude", { confirmTerminal: async () => false });
    const { id } = await prompted(f);
    await f.controller.answerTrust("terminal-a", id, "trust");
    f.output();
    await pause();
    expect(notices(f)).toHaveLength(1);
    expect(f.row().status).toBe("waiting");
  });

  it("leaves it to Codex's own report when Codex has already said it is waiting", async () => {
    const f = await stuck("codex");
    f.tui.state.extra = ["  Hooks need review", "› 1. Review hooks", "  enter continue · esc back"];
    f.output("\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/hooks\x1b\\");
    await pause();
    expect(notices(f)).toHaveLength(1);
  });

  const step = (prompt: string, cursor: 1 | 2 = 1) => [" Let's get started.", "", ...question(prompt, cursor)];
  const osc = (id: string) => `\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/${id}\x1b\\`;

  it("tells again when a different question sits under the same heading", async () => {
    const f = await stuck("claude");
    draw(f, step(FIRST));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    draw(f, step(FIRST, 2));
    await pause();
    expect(notices(f)).toHaveLength(1);
    draw(f, step("Select login method"));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(2));
    draw(f, step("Select login method", 2));
    await pause();
    expect(notices(f)).toHaveLength(2);
  });

  it("does not tell again when the cursor moves between choices set apart by blank lines", async () => {
    const signIn = (cursor: 1 | 2) => [
      "  Choose how you want to use Codex.",
      "",
      `${cursor === 1 ? ">" : " "} 1. Sign in with ChatGPT`,
      "     Usage included with your plan",
      "",
      `${cursor === 2 ? ">" : " "} 2. Sign in with Device Code`,
      "     Sign in from another device",
      "",
      "  Press enter to continue",
    ];
    const f = await stuck("codex");
    draw(f, signIn(1));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(1));
    draw(f, signIn(2));
    await pause();
    draw(f, signIn(1));
    await pause();
    expect(notices(f)).toHaveLength(1);
  });

  it("tells about the next question after a card fell back to the Mac", async () => {
    const f = await waiting("claude", { confirmTerminal: async () => false });
    const { id } = await prompted(f);
    await f.controller.answerTrust("terminal-a", id, "trust");
    f.output();
    await pause();
    expect(notices(f)).toHaveLength(1);
    draw(f, question("New MCP server found in this project"));
    await vi.waitFor(() => expect(notices(f)).toHaveLength(2));
    expect(f.row()).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" });
    draw(f, question("New MCP server found in this project", 2));
    await pause();
    expect(notices(f)).toHaveLength(2);
  });

  it("tells again when Codex moves on to another startup window", async () => {
    const f = await waiting("codex");
    await prompted(f);
    expect(notices(f)).toHaveLength(1);
    f.tui.state.extra = ["  Hooks need review", "› 1. Review hooks", "  enter continue · esc back"];
    f.output(osc("hooks"));
    await pause();
    expect(notices(f)).toHaveLength(2);
    f.output(osc("hooks"));
    f.output(osc("trust"));
    f.output(osc("hooks"));
    await pause();
    expect(notices(f)).toHaveLength(2);
    f.output(osc("update"));
    await pause();
    expect(notices(f)).toHaveLength(3);
  });
});
