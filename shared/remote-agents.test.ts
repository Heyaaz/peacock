import { describe, expect, it } from "vitest";
import { parseRemoteStartableAgents } from "./remote-agents.js";

const claude = { id: "claude", name: "Claude Code", version: "2.1.0", installed: true, runtime: "herdr", surface: "terminal" };

describe("startable agents from a host", () => {
  it("keeps only the known fields of agents this device can start", () => {
    expect(
      parseRemoteStartableAgents([
        { ...claude, binary: "/Users/someone/.local/bin/claude" },
        { id: "antigravity", name: "Antigravity", installed: true, runtime: "antigravity-acp", surface: "chat" },
        { id: "shell", name: "Shell", installed: true, runtime: "herdr", surface: "terminal" },
        { id: "gemini", name: "Gemini", installed: true, runtime: "herdr", surface: "terminal" },
        { id: "codex", name: "Codex", installed: true, runtime: "gjc", surface: "chat" },
        "claude",
      ]),
    ).toEqual([
      claude,
      { id: "antigravity", name: "Antigravity", installed: true, runtime: "antigravity-acp", surface: "chat" },
    ]);
  });

  it("answers nothing for a host that sent no list", () => {
    expect(parseRemoteStartableAgents(null)).toBeNull();
    expect(parseRemoteStartableAgents({ agents: [] })).toBeNull();
  });
});
