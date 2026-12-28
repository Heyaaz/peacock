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
