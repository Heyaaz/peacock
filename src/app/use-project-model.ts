import { useEffect, useMemo, useState } from "react";
import type { AgentSession } from "../backend/types";
import type { ParallelGroup } from "../../shared/parallel-run";
import type {
  ProjectPathResolution,
  RepoDesktopBridge,
} from "../../shared/repo-ipc";
import { t, useLanguage } from "../i18n";
import {
  ALL_PROJECTS_ID,
  buildProjectGroups,
  projectPathOf,
  remoteProjectId,
  resolveProjectSelection,
  sessionsOfProject,
} from "./project-model";
import { LOCAL_MACHINE_SECTION_ID, sessionListModel } from "./sidebar-model";
import type { SessionGrouping, SessionProjectRef } from "./sidebar-model";

export function useProjectModel(
  sessions: AgentSession[],
  parallelGroups: ParallelGroup[],
  repoBridge: RepoDesktopBridge | null,
  selectedProjectId: string,
  grouping: SessionGrouping,
  collapsedProjects: ReadonlySet<string>,
) {
  const language = useLanguage();
  // Git project roots, as the main process resolved them. Empty until that answer
  // arrives, and empty forever in a renderer with no desktop bridge; the grouping
  // falls back to workspace paths in that case rather than dropping sessions.
  const [projectResolutions, setProjectResolutions] = useState<
    ProjectPathResolution[]
  >([]);

  // Only local workspaces are resolved against the local filesystem and git.
  const workspaceKey = useMemo(
    () =>
      [...new Set(sessions.filter((session) => !session.machineId).map(projectPathOf))]
        .sort()
        .join("\n"),
    [sessions],
  );
  useEffect(() => {
    if (!repoBridge || !workspaceKey) return;
    let active = true;
    void repoBridge
      .resolveProjects(workspaceKey.split("\n"))
      .then((resolved) => {
        if (active) setProjectResolutions(resolved);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [repoBridge, workspaceKey]);

  const projectGroups = useMemo(
    () => buildProjectGroups(sessions, projectResolutions),
    [sessions, projectResolutions],
  );
  // A project whose last session was deleted must not leave the rail filtered by a
  // row that no longer exists.
  const activeProjectId = useMemo(
    () => resolveProjectSelection(selectedProjectId, projectGroups),
    [selectedProjectId, projectGroups],
  );
  const activeProject = useMemo(
    () => projectGroups.find((group) => group.id === activeProjectId) ?? null,
    [projectGroups, activeProjectId],
  );
  const filteredSessions = useMemo(
    () => sessionsOfProject(sessions, projectGroups, activeProjectId),
    [sessions, projectGroups, activeProjectId],
  );
  // One chosen project has nothing to section by project/machine, so the rail reads by state.
  const projectOf = useMemo(() => {
    if (activeProjectId !== ALL_PROJECTS_ID || grouping === "status") return undefined;
    if (grouping === "machine") {
      const localLabel = t("이 Mac");
      return (session: AgentSession): SessionProjectRef =>
        session.machineId
          ? {
              id: remoteProjectId(session.machineId),
              name: session.machineName?.trim() || session.machineId,
              kind: "remote-machine",
              machineId: session.machineId,
            }
          : {
              id: LOCAL_MACHINE_SECTION_ID,
              name: localLabel,
              kind: "local-machine",
            };
    }
    const refs = new Map<string, SessionProjectRef>();
    for (const project of projectGroups)
      for (const session of project.sessions)
        refs.set(session.id, {
          id: project.id,
          name: project.name,
          kind: project.machineId ? "remote-machine" : "project",
          ...(project.machineId ? { machineId: project.machineId } : {}),
        });
    return (session: AgentSession) => refs.get(session.id);
    // `language` ensures `t("이 Mac")` recomputes immediately on language switch.
  }, [grouping, activeProjectId, projectGroups, language]);
  // The digits the main process sends for ⌘1-⌘9 index this list, so it has to be the
  // rail's own order: the same rows the rail lists, sectioned the same way.
  const shortcutSessions = useMemo(
    () =>
      sessionListModel(
        filteredSessions.filter((session) => session.status !== "unknown"),
        { parallelGroups, projectOf, collapsedProjects },
      ).shortcuts,
    [filteredSessions, parallelGroups, projectOf, collapsedProjects],
  );

  return {
    projectGroups,
    activeProjectId,
    activeProject,
    filteredSessions,
    shortcutSessions,
    projectOf,
  };
}
