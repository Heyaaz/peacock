import { describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences } from "../../shared/agent-contract";
import { createTauriTerminalBridge } from "./tauri-terminal-bridge";

const preferences = (executable?: string): AgentControlPreferences =>
  ({ agents: executable ? { omp: { executable } } : {} }) as unknown as AgentControlPreferences;

describe("createTauriTerminalBridge", () => {
  it("detects installed agents with versions and configured executables", async () => {
    const findExecutable = vi.fn(async (name: string) => (name === "gjc" ? "/usr/local/bin/gjc" : null));
    const programVersion = vi.fn(async (program: string) => {
      if (program === "/usr/local/bin/gjc") return "1.2.3";
      if (program === "/custom/omp") return "omp 2.4.0";
      return null;
    });
    const bridge = createTauriTerminalBridge(async () => preferences("/custom/omp"), {
      findExecutable,
      programVersion,
    });
    const agents = await bridge.listAgents();
    const gjc = agents.find((agent) => agent.id === "gjc");
    const omp = agents.find((agent) => agent.id === "omp");
    const shell = agents.find((agent) => agent.id === "shell");
    expect(gjc).toMatchObject({ installed: true, binary: "/usr/local/bin/gjc", version: "1.2.3" });
    expect(omp).toMatchObject({ installed: true, binary: "/custom/omp", configured: true, version: "2.4.0" });
    expect(shell).toMatchObject({ installed: true });
    expect(programVersion).toHaveBeenCalledWith("/custom/omp", ["--version"]);
  });

  it("reports missing binaries honestly", async () => {
    const bridge = createTauriTerminalBridge(async () => preferences(), {
      findExecutable: async () => null,
      programVersion: async () => null,
    });
    const agents = await bridge.listAgents();
    expect(agents.find((agent) => agent.id === "omp")).toMatchObject({ installed: false });
    expect(agents.find((agent) => agent.id === "gjc")).toMatchObject({ installed: false });
  });

  describe("looking for one agent", () => {
    function setup() {
      let clock = 0;
      let executable: string | undefined;
      const installed = new Set(["claude", "codex", "omp"]);
      const programVersion = vi.fn(async (_program: string) => "2.1.400");
      const bridge = createTauriTerminalBridge(async () => preferences(executable), {
        findExecutable: async (name) => (installed.has(name) ? `/bin/${name}` : null),
        programVersion,
        now: () => new Date(clock),
      });
      return {
        bridge,
        installed,
        programVersion,
        pass: (ms: number) => {
          clock += ms;
        },
        configure: (path: string) => {
          executable = path;
        },
      };
    }

    it("runs each program once however many ask together", async () => {
      const { bridge, programVersion } = setup();
      const found = await Promise.all([
        bridge.findAgent("claude"),
        bridge.findAgent("codex"),
        bridge.findAgent("omp"),
        bridge.listAgents(),
      ]);
      expect(found[0]).toMatchObject({ id: "claude", installed: true, binary: "/bin/claude" });
      expect(programVersion).toHaveBeenCalledTimes(3);
    });

    it("answers from the last look at once and looks again behind it", async () => {
      const { bridge, programVersion, pass } = setup();
      await bridge.findAgent("claude");
      pass(60_000);
      programVersion.mockReset();
      const gate = Promise.withResolvers<string>();
      programVersion.mockImplementation(() => gate.promise);
      expect(await bridge.findAgent("claude")).toMatchObject({ version: "2.1.400" });
      expect(await bridge.findAgent("claude")).toMatchObject({ version: "2.1.400" });
      await vi.waitFor(() => expect(programVersion).toHaveBeenCalledTimes(3));
      gate.resolve("2.2.0");
      await vi.waitFor(async () => expect(await bridge.findAgent("claude")).toMatchObject({ version: "2.2.0" }));
    });

    it("looks first when the last look is old, missed the agent or used another program", async () => {
      const { bridge, installed, programVersion, pass, configure } = setup();
      expect(await bridge.findAgent("gjc")).toMatchObject({ installed: false });
      installed.add("gjc");
      pass(6_000);
      expect(await bridge.findAgent("gjc")).toMatchObject({ installed: true });
      configure("/custom/omp");
      pass(6_000);
      expect(await bridge.findAgent("omp")).toMatchObject({ binary: "/custom/omp" });
      installed.delete("claude");
      expect(await bridge.findAgent("claude")).toMatchObject({ installed: true });
      pass(6_000);
      expect(await bridge.findAgent("claude")).toMatchObject({ installed: false });
      installed.add("claude");
      pass(6_000);
      expect(await bridge.findAgent("claude")).toMatchObject({ installed: true });
      pass(10 * 60_000);
      programVersion.mockImplementation(async () => "3.0.0");
      expect(await bridge.findAgent("claude")).toMatchObject({ version: "3.0.0" });
    });
  });

  it("forwards sinceRevision and parses incremental transcript deltas from native sync", async () => {
    const syncCalls: Record<string, unknown>[] = [];
    const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === "native_terminal_transcript_sync") {
        const request = (args?.request ?? {}) as Record<string, unknown>;
        syncCalls.push(request);
        if (syncCalls.length === 1) {
          return {
            changed: true,
            revision: "rev-1",
            items: [
              {
                id: "terminal-1:u1",
                kind: "message",
                sessionId: "terminal-1",
                role: "user",
                content: "hello",
                createdAt: "10:00",
                streaming: false,
              },
            ],
          };
        }
        return {
          changed: true,
          revision: "rev-2",
          delta: true,
          upserts: [
            {
              id: "terminal-1:a1:0",
              kind: "message",
              sessionId: "terminal-1",
              role: "assistant",
              content: "world",
              createdAt: "10:01",
              streaming: false,
            },
          ],
          removedIds: [],
        };
      }
      if (command === "terminal_list") return [];
      if (command === "terminal_hooks_start") {
        return { claudeSettingsPath: "/tmp/s.json", ompExtensionPath: "/tmp/o.js" };
      }
      return undefined;
    });
    const stored = JSON.stringify({
      sessions: [
        {
          id: "terminal-1",
          title: "Claude",
          workspace: "/work",
          createdAt: "2026-12-28T00:00:00.000Z",
          agentKind: "claude",
          transcriptPath: "/home/u/.claude/projects/-work/s.jsonl",
        },
      ],
    });
    const bridge = createTauriTerminalBridge(async () => preferences(), {
      invokeNative,
      readStore: async () => stored,
      writeStore: async () => undefined,
      listenEvents: async () => () => undefined,
      listenHooks: async () => () => undefined,
    });
    await bridge.listSessions();

    const firstPage = await bridge.agents.getTranscriptPage("terminal-1");
    expect(firstPage.items.map((item) => item.id)).toEqual(["terminal-1:u1"]);
    expect(syncCalls[0]?.sinceRevision).toBeUndefined();

    const secondPage = await bridge.agents.getTranscriptPage("terminal-1");
    expect(secondPage.items.map((item) => item.id)).toEqual(["terminal-1:u1", "terminal-1:a1:0"]);
    expect(syncCalls[1]?.sinceRevision).toBe("rev-1");
    bridge.agents.dispose();
  });
});

describe("createTauriTerminalBridge output", () => {
  const id = "terminal-11111111-1111-4111-8111-111111111111";

  function host(during = 0, gate: Promise<void> = Promise.resolve()) {
    let asked = false;
    let handler: (payload: unknown) => void = () => undefined;
    let seq = 0;
    let count = 0;
    const output = (size = 4) => {
      const data = `<${count}>${"x".repeat(size)}`;
      count += 1;
      seq += data.length;
      handler({ kind: "output", id, generation: 1, data, seq });
    };
    const bridge = createTauriTerminalBridge(async () => preferences(), {
      invokeNative: async (command: string) => {
        if (command === "terminal_list") return [];
        if (command !== "terminal_start") return null;
        asked = true;
        await gate;
        for (let index = 0; index < during; index += 1) output();
        return { id, cwd: "/w", generation: 1, replay: "", replaySeq: 0, argv: [] };
      },
      listenEvents: async (listener) => {
        handler = listener;
        return () => undefined;
      },
      listenHooks: async () => () => undefined,
      listenDragDrop: async () => () => undefined,
      readStore: async () =>
        JSON.stringify({ sessions: [{ id, title: "w", workspace: "/w", createdAt: "2026-12-28T00:00:00.000Z", agentKind: "shell" }] }),
      writeStore: async () => undefined,
      findExecutable: async () => "/x/zsh",
      programVersion: async () => "1",
    });
    const open = async (token: number) => {
      const started = await bridge.start({ token, session: id, cwd: "/w", cols: 80, rows: 24 });
      const shown = { text: started.replay ?? "", stop: () => undefined as void };
      shown.stop = bridge.onOutput((event) => {
        shown.text += event.data;
      });
      return shown;
    };
    return { bridge, output, open, asked: () => asked, expected: () => Array.from({ length: count }, (_, index) => String(index)) };
  }
  const numbers = (text: string) => [...text.matchAll(/<(\d+)>/gu)].map((match) => match[1]);

  it("shows output that arrived while no view was open once, in order", async () => {
    const test = host();
    const first = await test.open(1);
    test.output();
    first.stop();
    await test.bridge.dispose(1);
    for (let index = 0; index < 50; index += 1) test.output();
    const again = await test.open(2);
    test.output();
    await vi.waitFor(() => expect(numbers(again.text)).toEqual(test.expected()));
  });

  it("shows output that arrived while the terminal was starting once", async () => {
    const test = host(5);
    const view = await test.open(1);
    test.output();
    await vi.waitFor(() => expect(numbers(view.text)).toEqual(test.expected()));
  });

  it("gives a view that came back before the terminal started everything it printed", async () => {
    const gate = Promise.withResolvers<void>();
    const test = host(3, gate.promise);
    const first = test.bridge.start({ token: 1, session: id, cwd: "/w", cols: 80, rows: 24 });
    await vi.waitFor(() => expect(test.asked()).toBe(true));
    await test.bridge.dispose(1);
    const second = test.open(2);
    gate.resolve();
    await first;
    const view = await second;
    test.output();
    await vi.waitFor(() => expect(numbers(view.text)).toEqual(test.expected()));
  });

  it("tells a waiting view why the terminal did not start", async () => {
    const gate = Promise.withResolvers<void>();
    const test = host(0, gate.promise);
    const first = test.bridge.start({ token: 1, session: id, cwd: "/w", cols: 80, rows: 24 });
    await vi.waitFor(() => expect(test.asked()).toBe(true));
    const second = test.bridge.start({ token: 2, session: id, cwd: "/w", cols: 80, rows: 24 });
    gate.reject(new Error("no shell"));
    await expect(first).rejects.toThrow("no shell");
    await expect(second).rejects.toThrow("no shell");
  });

  it("does not hold output for a listener when nobody has the terminal open", async () => {
    const test = host();
    const view = await test.open(1);
    view.stop();
    await test.bridge.dispose(1);
    for (let index = 0; index < 200; index += 1) test.output(500);
    let heard = 0;
    test.bridge.onOutput(() => {
      heard += 1;
    });
    expect(heard).toBe(0);
  });
});

describe("createTauriTerminalBridge resubmit", () => {
  const mark = { generation: 2, seq: 5 };

  async function resubmitted(invokeNative: (command: string, args?: Record<string, unknown>) => Promise<unknown>) {
    const bridge = createTauriTerminalBridge(async () => preferences(), { invokeNative });
    const controller = bridge.agents as unknown as {
      options: { resubmitTerminal(sessionId: string, expect: typeof mark): Promise<boolean> };
    };
    return controller.options.resubmitTerminal("terminal-a", mark);
  }

  it("asks the host to submit again and reports whether it did", async () => {
    const invokeNative = vi.fn(async () => ({ sent: true }));
    await expect(resubmitted(invokeNative)).resolves.toBe(true);
    expect(invokeNative).toHaveBeenCalledWith("terminal_resubmit", { id: "terminal-a", expect: mark });
    await expect(resubmitted(async () => ({ sent: false }))).resolves.toBe(false);
    await expect(resubmitted(async () => null)).resolves.toBe(false);
    await expect(
      resubmitted(async () => {
        throw new Error("unknown command");
      }),
    ).resolves.toBe(false);
  });
});
