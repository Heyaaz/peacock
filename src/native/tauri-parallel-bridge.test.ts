import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";
import type { TauriGjcBridge } from "./tauri-gjc-bridge";
import { createTauriParallelBridge } from "./tauri-parallel-bridge";

describe("createTauriParallelBridge", () => {
  it("starts a real worktree-backed parallel group and adopts an attempt", async () => {
    const store = new Map<string, string>();
    const commands: string[][] = [];
    const listeners: ((event: AgentEvent) => void)[] = [];
    const sessions: AgentSession[] = [];
    let nextSession = 0;
    const created: unknown[] = [];
    const bridge = {
      onEvent(listener: (event: AgentEvent) => void) {
        listeners.push(listener);
        return () => undefined;
      },
      async listSessions() {
        return sessions;
      },
      async createSession(input: { workspace: string; title?: string; runtime: string; isolation: string }) {
        created.push(input);
        const id = `parallel-session-${(nextSession += 1)}`;
        const session = {
          id,
          title: input.title ?? "Parallel",
          workspace: input.workspace,
          runtime: "omp-rpc",
          status: "idle",
          updatedAt: "now",
          updatedAtMs: 1,
        } as AgentSession;
        sessions.push(session);
        return session;
      },
      async setSessionConfig() {},
      async sendMessage() {
        return "prompt";
      },
      async hideSession() {},
    } as unknown as TauriGjcBridge;
    const parallel = createTauriParallelBridge({
      bridge,
      readStore: async (name) => store.get(name) ?? null,
      writeStore: async (name, content) => {
        store.set(name, content);
      },
      invokeNative: (async (command: string, args?: Record<string, unknown>) => {
        if (command === "native_create_dir") return null;
        if (command === "native_repo_run") {
          const argv = (args?.args ?? []) as string[];
          commands.push(argv);
          if (argv[0] === "rev-parse" && argv[1] === "--show-toplevel")
            return { stdout: "/tmp/workspace\n", stderr: "", code: 0 };
          if (argv[0] === "show-ref") return { stdout: "", stderr: "", code: 1 };
          return { stdout: "", stderr: "", code: 0 };
        }
        throw new Error(`unexpected command ${command}`);
      }) as never,
      now: () => T0,
      newId: () => "11111111-2222-4333-8444-555555555555",
      confirm: () => true,
      notify: () => undefined,
    });
    await parallel.list();
    const group = await parallel.start({
      title: "Try two models",
      workspace: "/tmp/workspace",
      prompt: "Do the thing",
      presets: ["default", "fast"],
    });
    expect(group.attempts.map((attempt) => attempt.branch)).toEqual([
      "peacock/best-of-11111111-1",
      "peacock/best-of-11111111-2",
    ]);
    await parallel.idle?.();
    const started = await parallel.list();
    expect(started[0]?.state.kind).toBe("running");
    expect(started[0]?.attempts.every((attempt) => attempt.state.kind === "started")).toBe(true);
    expect(created).toHaveLength(2);
    expect(commands.some((argv) => argv[0] === "worktree" && argv[1] === "add")).toBe(true);
    const adopted = await parallel.adopt(group.id, "1");
    expect(adopted.state).toMatchObject({ kind: "adopted", attemptId: "1" });
    const events = commands.length;
    expect(events).toBeGreaterThan(0);
    void listeners;
  });

  it("does not delete worktrees or branches when creation fails", async () => {
    const commands: string[][] = [];
    const bridge = {
      onEvent: () => () => undefined,
      listSessions: async () => [],
      createSession: async () => { throw new Error("must not create a session"); },
    } as unknown as TauriGjcBridge;
    const parallel = createTauriParallelBridge({
      bridge,
      readStore: async () => null,
      writeStore: async () => undefined,
      invokeNative: (async (_command: string, args?: Record<string, unknown>) => {
        if (_command === "native_create_dir") return null;
        const argv = (args?.args ?? []) as string[];
        commands.push(argv);
        if (argv[0] === "rev-parse") return { stdout: "/tmp/workspace\n", code: 0 };
        if (argv[0] === "show-ref") return { code: 1 };
        if (argv[1] === "add") return { stderr: "already exists", code: 128 };
        if (argv[1] === "list") return { stdout: "", code: 0 };
        return { stdout: "", code: 0 };
      }) as never,
      now: () => T0,
      newId: () => "11111111-2222-4333-8444-555555555555",
      confirm: () => true,
      notify: () => undefined,
    });
    const group = await parallel.start({
      title: "Failure", workspace: "/tmp/workspace", prompt: "x", presets: ["default", "fast"],
    });
    await parallel.idle?.();
    expect(commands.filter((argv) => argv[0] === "worktree" && argv[1] === "remove")).toEqual([]);
    expect(commands.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([]);
    expect((await parallel.list()).find((item) => item.id === group.id)?.state.kind).toBe("comparing");
  });
});

const T0 = Date.parse("2026-12-15T00:00:00.000Z");
