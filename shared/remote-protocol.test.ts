import { describe, expect, it } from "vitest";
import { runsInTerminal, type AgentSession } from "./agent-contract.js";
import { permissionAllows, REMOTE_API, toRemoteEvent, toRemoteSession } from "./remote-protocol.js";

const row = (overrides: Partial<AgentSession>): AgentSession => ({
  id: "s",
  title: "t",
  subtitle: "",
  workspace: "/w",
  runtime: "gjc",
  status: "idle",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#000",
  ownership: "gajae",
  attachment: "attached",
  ...overrides,
});

const olderRunsInTerminal = (session: Pick<AgentSession, "runtime" | "agentKind">) =>
  session.runtime === "herdr" || (session.runtime as string) === "terminal" || (session.agentKind !== undefined && session.agentKind !== "gjc");

describe("remote wire names", () => {
  it("keeps the pre-P5 name for terminal sessions", () => {
    expect(toRemoteSession(row({ runtime: "herdr", agentKind: "claude" })).runtime).toBe("terminal");
    expect(toRemoteEvent({ type: "session.updated", session: row({ runtime: "herdr" }) })).toMatchObject({ session: { runtime: "terminal" } });
  });

  it("keeps the orchestrator mark on the way to a remote device", () => {
    const conductor = row({ runtime: "herdr", agentKind: "claude", orchestrator: true });
    expect(toRemoteSession(conductor).orchestrator).toBe(true);
    expect(toRemoteEvent({ type: "session.updated", session: conductor })).toMatchObject({ session: { orchestrator: true } });
    expect(toRemoteSession(row({ runtime: "antigravity-acp", orchestrator: true })).orchestrator).toBe(true);
  });

  it("lets a view-only device read which agents the host can start, but not start one", () => {
    expect(REMOTE_API.agents).toBe("/api/agents");
    expect(permissionAllows("view", "agents")).toBe(true);
    expect(permissionAllows("view", "create-session")).toBe(false);
  });

  it("lets a view-only device read delegations but not change auto wake", () => {
    expect(permissionAllows("view", "delegations")).toBe(true);
    expect(permissionAllows("view", "set-auto-wake")).toBe(false);
    expect(permissionAllows("control", "set-auto-wake")).toBe(true);
    expect(permissionAllows("view", "answer-trust")).toBe(false);
    expect(permissionAllows("control", "answer-trust")).toBe(true);
    expect(REMOTE_API.trust("a/1")).toBe("/api/sessions/a%2F1/trust");
  });

  it("keeps an omp RPC chat's own name: an older PWA shows it as omp's chat, a newer one as a conversation (design §10)", () => {
    const chat = row({ runtime: "omp-rpc", agentKind: "omp", surfaces: ["chat"] });
    const wire = toRemoteSession(chat);
    expect(wire.runtime).toBe("omp-rpc");
    expect(olderRunsInTerminal(wire)).toBe(true);
    expect(runsInTerminal(wire)).toBe(false);
  });
});
