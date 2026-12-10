import { describe, expect, it } from "vitest";
import { filesPaneDirectory } from "./shell";

const localSession = { workspace: "/Users/me/project" };
const remoteSession = { workspace: "/home/air/work", machineId: "machine-1" };

describe("filesPaneDirectory", () => {
  it("opens a local file pane in the session workspace", () => {
    expect(filesPaneDirectory({}, localSession)).toBe("/Users/me/project");
  });

  it("never sends a local workspace to a remote machine", () => {
    expect(filesPaneDirectory({ machineId: "machine-1" }, localSession)).toBeUndefined();
  });

  it("opens a remote pane in the remote session's own workspace", () => {
    expect(filesPaneDirectory({ machineId: "machine-1" }, remoteSession)).toBe(
      "/home/air/work",
    );
  });

  it("keeps a directory the caller opened explicitly", () => {
    expect(
      filesPaneDirectory({ machineId: "machine-1", directory: "/var/log" }, localSession),
    ).toBe("/var/log");
  });
});
