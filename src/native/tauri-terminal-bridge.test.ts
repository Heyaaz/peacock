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
});
