import { describe, expect, it } from "vitest";
import {
  isMachineLost,
  machineConnectionNotice,
  type MachineConnectionEntry,
} from "./machine-connection";

const home: MachineConnectionEntry = { id: "m-home", name: "집 PC", status: "connected" };
const office: MachineConnectionEntry = { id: "m-office", name: "사무실 Mac", status: "connected" };

function patched(entry: MachineConnectionEntry, patch: Partial<MachineConnectionEntry>): MachineConnectionEntry {
  return { ...entry, ...patch };
}

describe("isMachineLost", () => {
  it("is lost for a known machine that is disconnected, in error, or dialing", () => {
    for (const status of ["disconnected", "error", "connecting"] as const) {
      expect(isMachineLost([patched(home, { status })], "m-home")).toBe(true);
    }
  });

  it("is not lost while the machine is connected", () => {
    expect(isMachineLost([home], "m-home")).toBe(false);
  });

  it("is not lost for a local screen or a machine the list does not know", () => {
    expect(isMachineLost([patched(home, { status: "error" })], undefined)).toBe(false);
    expect(isMachineLost([patched(home, { status: "error" })], "")).toBe(false);
    // Removed, or not read yet: nothing to wait for, so the screen shows its own error.
    expect(isMachineLost([], "m-home")).toBe(false);
    expect(isMachineLost([patched(home, { status: "error" })], "m-gone")).toBe(false);
  });
});

describe("machineConnectionNotice", () => {
  it("is null when every machine on screen is connected, or none is remote", () => {
    expect(machineConnectionNotice([home, office], ["m-home", "m-office"])).toBeNull();
    expect(machineConnectionNotice([patched(home, { status: "error" })], [undefined, undefined])).toBeNull();
    expect(machineConnectionNotice([], ["m-home"])).toBeNull();
  });

  it("names the machine that cannot be reached and says nothing is retrying", () => {
    expect(
      machineConnectionNotice([patched(home, { status: "disconnected" })], ["m-home"]),
    ).toEqual({ machineId: "m-home", machineName: "집 PC", reconnecting: false });
  });

  it("says a connection attempt is under way while the machine is dialing", () => {
    expect(
      machineConnectionNotice([patched(home, { status: "connecting" })], ["m-home"]),
    ).toEqual({ machineId: "m-home", machineName: "집 PC", reconnecting: true });
  });

  it("carries why the last attempt failed only when the machine is in error", () => {
    const failed = patched(home, { status: "error", lastError: "relay timed out" });
    expect(machineConnectionNotice([failed], ["m-home"])?.detail).toBe("relay timed out");
    const closed = patched(home, { status: "disconnected", lastError: "stale" });
    expect(machineConnectionNotice([closed], ["m-home"])).not.toHaveProperty("detail");
  });

  it("picks the first lost machine in priority order and skips local screens", () => {
    const machines = [patched(home, { status: "error" }), patched(office, { status: "disconnected" })];
    expect(machineConnectionNotice(machines, [undefined, "m-office", "m-home"])?.machineId).toBe("m-office");
    expect(machineConnectionNotice(machines, ["m-home", "m-office"])?.machineId).toBe("m-home");
    // A connected machine ahead of a lost one does not hide it.
    expect(machineConnectionNotice([home, ...machines.slice(1)], ["m-home", "m-office"])?.machineId).toBe("m-office");
  });
});
