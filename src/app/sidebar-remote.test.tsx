import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import type { AgentSession } from "../backend/types";
import { setLanguageMode } from "../i18n";
import {
  ALL_PROJECTS_ID,
  buildProjectGroups,
  remoteProjectId,
} from "./project-model";
import {
  LOCAL_MACHINE_SECTION_ID,
  sessionListModel,
  type SessionProjectRef,
} from "./sidebar-model";
import { projectSelectorOptions, Sidebar } from "./sidebar";

afterEach(() => setLanguageMode("ko"));

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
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
    agentKind: "shell",
    ...overrides,
  };
}

function makeMachine(overrides: Partial<RemoteMachineSummary> = {}): RemoteMachineSummary {
  return {
    id: "m-build",
    hostId: "host-build",
    name: "build-box",
    fingerprint: "AA BB CC",
    relayUrl: "wss://relay.example.com",
    status: "connected",
    addedAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

const noop = () => undefined;

describe("Remote terminal sidebar model & UI", () => {
  it("isolates remote machines in buildProjectGroups so identical ~ paths never merge with local projects", () => {
    const local = makeSession({ id: "local-1", workspace: "/Users/dev/peacock" });
    const remoteA = makeSession({
      id: "rem-a",
      workspace: "~",
      machineId: "m-a",
      machineName: "alpha-box",
    });
    const remoteB = makeSession({
      id: "rem-b",
      workspace: "~",
      machineId: "m-b",
      machineName: "beta-box",
    });

    const groups = buildProjectGroups([remoteB, local, remoteA], [
      { path: "/Users/dev/peacock", root: "/Users/dev/peacock", repository: true },
    ]);
    expect(groups.map((g) => g.id)).toEqual([
      "/Users/dev/peacock",
      remoteProjectId("m-a"),
      remoteProjectId("m-b"),
    ]);
    expect(groups[0]?.repository).toBe(true);
    expect(groups[1]?.machineId).toBe("m-a");
    expect(groups[2]?.machineId).toBe("m-b");
  });

  it("orders local machine before remote machines in machine grouping while keeping needs-input on top", () => {
    const waiting = makeSession({ id: "wait", status: "waiting", machineId: "m-a", machineName: "alpha" });
    const local = makeSession({ id: "loc", status: "idle" });
    const remote = makeSession({ id: "rem", status: "idle", machineId: "m-a", machineName: "alpha" });

    const projectOf = (s: AgentSession): SessionProjectRef =>
      s.machineId
        ? { id: remoteProjectId(s.machineId), name: s.machineName ?? s.machineId, kind: "remote-machine", machineId: s.machineId }
        : { id: LOCAL_MACHINE_SECTION_ID, name: "This Mac", kind: "local-machine" };

    const model = sessionListModel([remote, local, waiting], { projectOf });
    expect(model.groups.map((g) => g.id)).toEqual([
      "needs-input",
      `project:${LOCAL_MACHINE_SECTION_ID}`,
      `project:${remoteProjectId("m-a")}`,
    ]);
  });

  it("renders remote machine controls and translates cleanly into Korean and English", () => {
    const local = makeSession({ id: "local-1" });
    const remote = makeSession({
      id: "rem-1",
      title: "dev-shell",
      subtitle: "~",
      workspace: "~",
      machineId: "m-build",
      machineName: "build-box",
    });
    const idleMachine = makeMachine({ id: "m-vps", name: "vps-tokyo", status: "disconnected" });
    const activeMachine = makeMachine({ id: "m-build", name: "build-box", status: "connected" });
    const projects = buildProjectGroups([local, remote], [
      { path: "/Users/dev/peacock", root: "/Users/dev/peacock", repository: true },
    ]);

    const commonProps = {
      sessions: [local, remote],
      selectedId: local.id,
      projects,
      projectId: ALL_PROJECTS_ID,
      grouping: "project" as const,
      onGroupingChange: noop,
      collapsedProjects: new Set<string>(),
      onToggleProject: noop,
      onProjectChange: noop,
      onOpenRepository: noop,
      onOpenProjects: noop,
      inboxCount: 0,
      inboxOpen: false,
      onToggleInbox: noop,
      onOpenProjectGithub: noop,
      onOpenProjectFolder: noop,
      searchQuery: "",
      onSearchChange: noop,
      onSearchOpen: noop,
      onSelect: noop,
      onCreate: noop,
      onFork: noop,
      onResume: noop,
      onRename: noop,
      onDelete: noop,
      onHide: noop,
      onSettings: noop,
      remoteMachines: [activeMachine, idleMachine],
      onOpenRemoteTerminal: noop,
      onConnectMachine: noop,
      onOpenRemoteFiles: noop,
    };

    // Korean
    setLanguageMode("ko");
    const koOptions = projectSelectorOptions(projects);
    expect(koOptions.find((o) => o.value === remoteProjectId("m-build"))?.label).toBe("원격: build-box");
    const koMarkup = renderToStaticMarkup(createElement(Sidebar, commonProps));
    expect(koMarkup).toContain("머신");
    expect(koMarkup).toContain("원격 머신");
    expect(koMarkup).toContain("vps-tokyo");
    expect(koMarkup).toContain("build-box");

    // English
    setLanguageMode("en");
    const enOptions = projectSelectorOptions(projects);
    expect(enOptions.find((o) => o.value === remoteProjectId("m-build"))?.label).toBe("Remote: build-box");
    const enMarkup = renderToStaticMarkup(
      createElement(Sidebar, {
        ...commonProps,
        projectId: remoteProjectId("m-build"),
      }),
    );
    expect(enMarkup).toContain("Remote files");
    expect(enMarkup).not.toContain("View repo");
  });
});
