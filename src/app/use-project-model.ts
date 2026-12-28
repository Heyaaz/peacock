import { useEffect, useMemo, useState } from "react";
import type { AgentSession } from "../backend/types";
import type { ParallelGroup } from "../../shared/parallel-run";
import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import type {
  ProjectPathResolution,
  RepoDesktopBridge,
} from "../../shared/repo-ipc";
import { sessionsOnConnectedMachines } from "./machine-connection";
import { t, useLanguage } from "../i18n";
import {
  ALL_PROJECTS_ID,
  buildProjectGroups,
  projectPathOf,
  remoteProjectId,
  resolveProjectSelection,
  sessionsOfProject,
} from "./project-model";
import { LOCAL_MACHINE_SECTION_ID, needsStatusCheck, sessionListModel } from "./sidebar-model";
import type { SessionGrouping, SessionProjectRef } from "./sidebar-model";
import type { ProjectGroup } from "./project-model";

export interface ProjectModel {
  projectGroups: ProjectGroup[];
  activeProjectId: string;
  activeProject: ProjectGroup | null;
  filteredSessions: AgentSession[];
  shortcutSessions: AgentSession[];
  projectOf: ((session: AgentSession) => SessionProjectRef | undefined) | undefined;
}

export function useProjectModel(
  sessions: AgentSession[],
  parallelGroups: ParallelGroup[],
  repoBridge: RepoDesktopBridge | null,
  selectedProjectId: string,
  grouping: SessionGrouping,
  collapsedProjects: ReadonlySet<string>,
  remoteMachines: readonly RemoteMachineSummary[] = [],
  conductorOf?: ReadonlyMap<string, string>,
): ProjectModel {
  const language = useLanguage();
  const [projectResolutions, setProjectResolutions] = useState<
    ProjectPathResolution[]
  >([]);

  const visibleSessions = useMemo(
    () => sessionsOnConnectedMachines(sessions, remoteMachines),
    [sessions, remoteMachines],
  );
  const workspaceKey = useMemo(
    () =>
      [...new Set(visibleSessions.filter((session) => !session.machineId).map(projectPathOf))]
        .sort()
        .join("\n"),
    [visibleSessions],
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
    () => buildProjectGroups(visibleSessions, projectResolutions),
    [visibleSessions, projectResolutions],
  );
  const activeProjectId = useMemo(
    () => resolveProjectSelection(selectedProjectId, projectGroups),
    [selectedProjectId, projectGroups],
  );
  const activeProject = useMemo(
    () => projectGroups.find((group) => group.id === activeProjectId) ?? null,
    [projectGroups, activeProjectId],
  );
  const filteredSessions = useMemo(
    () => sessionsOfProject(visibleSessions, projectGroups, activeProjectId),
    [visibleSessions, projectGroups, activeProjectId],
  );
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
  }, [grouping, activeProjectId, projectGroups, language]);
  const shortcutSessions = useMemo(
    () =>
      sessionListModel(
        filteredSessions.filter((session) => !needsStatusCheck(session)),
        { parallelGroups, projectOf, collapsedProjects, conductorOf },
      ).shortcuts,
    [filteredSessions, parallelGroups, projectOf, collapsedProjects, conductorOf],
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
