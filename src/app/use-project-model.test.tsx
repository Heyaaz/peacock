/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import type { AgentSession } from "../backend/types";
import { ALL_PROJECTS_ID, remoteProjectId } from "./project-model";
import { useProjectModel, type ProjectModel } from "./use-project-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function session(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "s-1",
    title: "Shell",
    subtitle: "peacock",
    workspace: "/Users/dev/peacock",
    runtime: "herdr",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 1_000,
    pinned: false,
    unread: false,
    accent: "#56d4dd",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

function machine(
  id: string,
  status: RemoteMachineSummary["status"],
): RemoteMachineSummary {
  return {
    id,
    hostId: `host-${id}`,
    name: id,
    fingerprint: "AA BB CC",
    relayUrl: "wss://relay.example.com",
    status,
    addedAt: "2026-12-10T00:00:00.000Z",
  };
}

async function model(
  sessions: AgentSession[],
  machines: RemoteMachineSummary[],
  selectedProjectId: string = ALL_PROJECTS_ID,
  conductorOf?: ReadonlyMap<string, string>,
): Promise<ProjectModel> {
  let latest: ProjectModel | undefined;
  function Probe() {
    const current = useProjectModel(
      sessions,
      [],
      null,
      selectedProjectId,
      "project",
      new Set<string>(),
      machines,
      conductorOf,
    );
    useEffect(() => {
      latest = current;
    });
    return null;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Probe));
  });
  return latest!;
}

describe("useProjectModel remote session visibility", () => {
  const local = session({ id: "local-1" });
  const remote = session({
    id: "rem-air",
    workspace: "~",
    machineId: "m-air",
    machineName: "air",
  });

  it("hides sessions on machines that are not connected", async () => {
    for (const status of ["disconnected", "connecting", "error"] as const) {
      const result = await model([local, remote], [machine("m-air", status)]);
      expect(result.projectGroups.map((group) => group.id)).toEqual([
        "/Users/dev/peacock",
      ]);
      expect(result.filteredSessions.map((entry) => entry.id)).toEqual([
        "local-1",
      ]);
      expect(result.shortcutSessions.map((entry) => entry.id)).toEqual([
        "local-1",
      ]);
      act(() => root?.unmount());
      root = undefined;
      host?.remove();
      host = undefined;
    }
  });

  it("hides sessions whose machine is no longer listed", async () => {
    const result = await model([local, remote], []);
    expect(result.projectGroups.map((group) => group.id)).toEqual([
      "/Users/dev/peacock",
    ]);
    expect(result.filteredSessions.map((entry) => entry.id)).toEqual([
      "local-1",
    ]);
  });

  it("shows a session again once its machine is connected", async () => {
    const result = await model([local, remote], [machine("m-air", "connected")]);
    expect(result.projectGroups.map((group) => group.id)).toEqual([
      "/Users/dev/peacock",
      remoteProjectId("m-air"),
    ]);
    expect(result.filteredSessions.map((entry) => entry.id)).toEqual([
      "local-1",
      "rem-air",
    ]);
  });

  it("numbers the shortcuts the way the rows are drawn with a worker under its conductor", async () => {
    const result = await model(
      [session({ id: "worker", updatedAtMs: 3_000 }), session({ id: "other", updatedAtMs: 2_000 }), session({ id: "conductor" })],
      [],
      ALL_PROJECTS_ID,
      new Map([["worker", "conductor"]]),
    );
    expect(result.shortcutSessions.map((entry) => entry.id)).toEqual(["conductor", "other"]);
  });

  it("falls back to all projects when the chosen remote project is hidden", async () => {
    const result = await model(
      [local, remote],
      [machine("m-air", "disconnected")],
      remoteProjectId("m-air"),
    );
    expect(result.activeProjectId).toBe(ALL_PROJECTS_ID);
    expect(result.filteredSessions.map((entry) => entry.id)).toEqual([
      "local-1",
    ]);
  });
});
