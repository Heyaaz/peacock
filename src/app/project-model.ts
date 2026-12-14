import type { ProjectPathResolution } from "../../shared/repo-ipc";
import { projectPathOf } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";

export const ALL_PROJECTS_ID = "all";

export const REMOTE_PROJECT_PREFIX = "remote:";

export function remoteProjectId(machineId: string): string {
  return `${REMOTE_PROJECT_PREFIX}${machineId}`;
}

export function remoteMachineIdOfProject(projectId: string): string | undefined {
  return projectId.startsWith(REMOTE_PROJECT_PREFIX)
    ? projectId.slice(REMOTE_PROJECT_PREFIX.length)
    : undefined;
}

export interface ProjectGroup {
  id: string;
  name: string;
  root: string;
  repository: boolean;
  machineId?: string;
  sessions: AgentSession[];
}

export { projectPathOf } from "../../shared/agent-contract";

export function projectRootOf(
  session: AgentSession,
  resolutions: ReadonlyMap<string, ProjectPathResolution>,
): { root: string; repository: boolean } {
  if (session.machineId) {
    return { root: remoteProjectId(session.machineId), repository: false };
  }
  const path = projectPathOf(session);
  const resolution = resolutions.get(path);
  return resolution
    ? { root: resolution.root, repository: resolution.repository }
    : { root: path, repository: false };
}

export function projectNameOf(root: string): string {
  const segments = root.split("/").filter(Boolean);
  return segments.at(-1) ?? (root || "Workspace");
}

export function buildProjectGroups(
  sessions: readonly AgentSession[],
  resolutions: readonly ProjectPathResolution[],
): ProjectGroup[] {
  const byPath = new Map(
    resolutions.map((resolution) => [resolution.path, resolution]),
  );
  const groups = new Map<string, ProjectGroup>();
  for (const session of sessions) {
    if (session.machineId) {
      const id = remoteProjectId(session.machineId);
      const existing = groups.get(id);
      if (existing) {
        existing.sessions.push(session);
        continue;
      }
      groups.set(id, {
        id,
        name: session.machineName?.trim() || session.machineId,
        root: session.workspace || "~",
        repository: false,
        machineId: session.machineId,
        sessions: [session],
      });
      continue;
    }
    const { root, repository } = projectRootOf(session, byPath);
    const existing = groups.get(root);
    if (existing) {
      existing.sessions.push(session);
      continue;
    }
    groups.set(root, {
      id: root,
      name: projectNameOf(root),
      root,
      repository,
      sessions: [session],
    });
  }
  return [...groups.values()].sort(
    (left, right) =>
      Number(Boolean(left.machineId)) - Number(Boolean(right.machineId)) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}

export function resolveProjectSelection(
  selectedId: string,
  groups: readonly ProjectGroup[],
): string {
  return groups.some((group) => group.id === selectedId)
    ? selectedId
    : ALL_PROJECTS_ID;
}

export function sessionsOfProject(
  sessions: readonly AgentSession[],
  groups: readonly ProjectGroup[],
  selectedId: string,
): AgentSession[] {
  if (selectedId === ALL_PROJECTS_ID) return [...sessions];
  const group = groups.find((candidate) => candidate.id === selectedId);
  if (!group) return [...sessions];
  const member = new Set(group.sessions.map((session) => session.id));
  return sessions.filter((session) => member.has(session.id));
}

export function sessionsInPath(
  sessions: readonly AgentSession[],
  path: string,
): AgentSession[] {
  return sessions.filter((session) => !session.machineId && session.workspace === path);
}
