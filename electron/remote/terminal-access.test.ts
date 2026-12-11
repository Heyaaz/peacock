import { describe, expect, it } from "vitest";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import {
  isTerminalRouteId,
  remoteTerminalRow,
  terminalAccessAllowed,
  terminalDeviceAllowed,
  type TerminalGateInput,
} from "./terminal-access.js";

const AIR = "machine-air";
const shellOnAir = { agentKind: "shell" as const, machineId: AIR };
const control = { permission: "control" as const, terminal: true };

function gate(overrides: Partial<TerminalGateInput>): boolean {
  return terminalAccessAllowed({
    identity: false,
    device: control,
    record: shellOnAir,
    allowedMachines: [AIR],
    ...overrides,
  });
}

describe("terminal access gate (mobile M3)", () => {
  // Every row but the first is one condition broken: each alone must close the gate.
  it.each<[string, Partial<TerminalGateInput>, boolean]>([
    ["paired control device, terminal on, shell on an allowed computer", {}, true],
    ["view device, even with the flag", { device: { permission: "view", terminal: true } }, false],
    ["control device with terminal access off", { device: { permission: "control" } }, false],
    ["control device with terminal explicitly false", { device: { permission: "control", terminal: false } }, false],
    ["the owner's Tailscale identity", { identity: true }, false],
    ["the owner's Tailscale identity even with a flagged record", { identity: true, device: control }, false],
    ["no device record (revoked)", { device: undefined }, false],
    ["computer not allowed", { allowedMachines: ["machine-other"] }, false],
    ["no computer allowed (switch off)", { allowedMachines: [] }, false],
    ["this Mac's own shell", { record: { agentKind: "shell" } }, false],
    ["an agent's terminal on an allowed computer", { record: { agentKind: "claude", machineId: AIR } }, false],
    ["a GJC session", { record: { agentKind: "gjc", machineId: AIR } }, false],
    ["no such session", { record: undefined }, false],
  ])("%s → %s", (_label, overrides, expected) => {
    expect(gate(overrides)).toBe(expected);
  });

  it("reads a record with no agent named as a shell, as the store does", () => {
    expect(gate({ record: { machineId: AIR } })).toBe(true);
  });

  it("asks the same of a device before any session", () => {
    expect(terminalDeviceAllowed({ identity: false, device: control, allowedMachines: [] })).toBe(true);
    expect(terminalDeviceAllowed({ identity: true, device: control, allowedMachines: [AIR] })).toBe(false);
    expect(terminalDeviceAllowed({ identity: false, device: { permission: "view", terminal: true }, allowedMachines: [AIR] })).toBe(false);
    expect(terminalDeviceAllowed({ identity: false, device: { permission: "control" }, allowedMachines: [AIR] })).toBe(false);
  });
});

describe("terminal route IDs", () => {
  it.each([
    ["terminal-0f6c2a4e-8a3b-4b1e-9d3c-1f2e3d4c5b6a", true],
    ["terminal-abc", true],
    ["terminal-", false],
    ["s-1", false],
    ["terminal-../state", false],
    ["terminal-a/b", false],
    ["terminal-a.b", false],
    ["terminal-a%2Fb", false],
    ["../terminal-a", false],
    [`terminal-${"a".repeat(129)}`, false],
  ])("%s → %s", (id, expected) => {
    expect(isTerminalRouteId(id)).toBe(expected);
  });
});

describe("terminal rows for a phone", () => {
  it("is the sidebar row under the wire name, without hc's terminal address", () => {
    const record: TerminalSessionRecord = {
      id: "terminal-abc",
      title: "Air · zsh",
      workspace: "~/code",
      createdAt: new Date(0).toISOString(),
      agentKind: "shell",
      machineId: AIR,
      machineName: "Air",
      coreId: "core1",
      terminalAddress: "t7",
    };
    const row = remoteTerminalRow(record);
    expect(row).toMatchObject({ id: "terminal-abc", title: "Air · zsh", machineId: AIR, machineName: "Air", agentKind: "shell" });
    expect(row.runtime as string).toBe("terminal");
    expect(row).not.toHaveProperty("terminalAddress");
  });
});
