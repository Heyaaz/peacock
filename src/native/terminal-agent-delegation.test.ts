import { describe, expect, it } from "vitest";
import {
  claudeConductorArgs,
  claudeMcpConfig,
  codexConductorArgs,
  delegatedLaunchArgs,
  parseDelegationServer,
  parseSessionDelegation,
} from "./terminal-agent-delegation";

const server = {
  command: "/Applications/Peacock.app/Contents/MacOS/peacock",
  args: ["--delegate-mcp"],
  env: { PEACOCK_DELEGATE_SOCKET: "/data/d.sock", PEACOCK_DELEGATE_TOKEN_FILE: "/data/a b\"c.token" },
};

describe("delegated worker launch arguments", () => {
  it("never keeps the person's permission mode and ends with the variadic deny list", () => {
    expect(delegatedLaunchArgs("claude", { model: "opus", effort: "high", permissionMode: "bypassPermissions" }, "read")).toEqual([
      "--model",
      "opus",
      "--effort",
      "high",
      "--no-chrome",
      "--permission-mode",
      "default",
      "--disallowedTools",
      "Edit",
      "Write",
      "NotebookEdit",
      "EnterWorktree",
    ]);
    expect(delegatedLaunchArgs("claude", { permissionMode: "bypassPermissions" }, "write")).toEqual([
      "--permission-mode",
      "bypassPermissions",
      "--no-chrome",
    ]);
  });

  it("pins the codex sandbox, approval policy and reviewer of a read worker only", () => {
    expect(delegatedLaunchArgs("codex", { model: "gpt-6", effort: "low" }, "read")).toEqual([
      "--model",
      "gpt-6",
      "-c",
      'model_reasoning_effort="low"',
      "-s",
      "read-only",
      "-a",
      "on-request",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      'approvals_reviewer="user"',
    ]);
    expect(delegatedLaunchArgs("codex", undefined, "write")).toEqual(["-c", "check_for_update_on_startup=false"]);
  });
});

describe("delegation records", () => {
  it("keeps only a known access and a well formed worktree", () => {
    expect(parseSessionDelegation({ access: "read" })).toEqual({ access: "read" });
    expect(parseSessionDelegation({ access: "admin" })).toBeUndefined();
    expect(parseSessionDelegation("read")).toBeUndefined();
    expect(parseSessionDelegation({ access: "write", worktree: { path: 1 } })).toEqual({ access: "write" });
  });
});

describe("conductor server arguments", () => {
  it("rejects a server description it cannot launch", () => {
    expect(parseDelegationServer(server)).toEqual(server);
    expect(parseDelegationServer({ command: "relative/peacock", args: [], env: {} })).toBeUndefined();
    expect(parseDelegationServer({ command: "/bin/x", args: [1], env: {} })).toBeUndefined();
    expect(parseDelegationServer({ command: "/bin/x", args: [], env: { "BAD KEY": "v" } })).toBeUndefined();
    expect(parseDelegationServer(undefined)).toBeUndefined();
  });

  it("hands Claude a config file and allows only our tools", () => {
    expect(JSON.parse(claudeMcpConfig(server))).toEqual({
      mcpServers: { peacock: { type: "stdio", ...server } },
    });
    expect(claudeConductorArgs("/data/mcp.json")).toEqual([
      "--mcp-config",
      "/data/mcp.json",
      "--allowedTools",
      "mcp__peacock__delegate",
      "mcp__peacock__wait",
      "mcp__peacock__cancel",
    ]);
  });

  it("hands Codex TOML overrides that keep quotes intact", () => {
    expect(codexConductorArgs(server)).toEqual([
      "-c",
      'mcp_servers.peacock.command="/Applications/Peacock.app/Contents/MacOS/peacock"',
      "-c",
      'mcp_servers.peacock.args=["--delegate-mcp"]',
      "-c",
      'mcp_servers.peacock.env={PEACOCK_DELEGATE_SOCKET="/data/d.sock",PEACOCK_DELEGATE_TOKEN_FILE="/data/a b\\"c.token"}',
      "-c",
      'mcp_servers.peacock.default_tools_approval_mode="approve"',
      "-c",
      "mcp_servers.peacock.tool_timeout_sec=600",
    ]);
  });
});
