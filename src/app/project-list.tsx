import { FolderGit2, FolderOpen, Layers, Server, X } from "lucide-react";
import type { ProjectGroup } from "./project-model";
import { t } from "../i18n";

export interface ProjectListProps {
  projects: readonly ProjectGroup[];
  /** The project the rail is filtered by, or the all-projects sentinel. */
  activeId: string;
  onSelect: (projectId: string) => void;
  /** Opens one project's repository screen; the list is how a project gets chosen. */
  onOpenRepository: (projectId: string) => void;
  /** Opens the remote file viewer for a paired machine group. */
  onOpenRemoteFiles?: (machineId: string, machineName: string) => void;
  onClose: () => void;
}

/**
 * The project list 전체 프로젝트 offers instead of a single 레포 보기.
 */
export function ProjectList({
  projects,
  activeId,
  onSelect,
  onOpenRepository,
  onOpenRemoteFiles,
  onClose,
}: ProjectListProps) {
  return (
    <main className="project-list">
      <header className="project-list__header">
        <Layers size={16} />
        <strong>{t("프로젝트 목록")}</strong>
        <small>
          {projects.length}
          {t("개 프로젝트")}
        </small>
        <button
          type="button"
          className="icon-button"
          title={t("대화로 돌아가기")}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>
      {projects.length === 0 ? (
        <p className="project-list__empty">
          {t("프로젝트가 없습니다. 세션을 만들면 그 작업 폴더가 프로젝트가 됩니다.")}{" "}
        </p>
      ) : (
        <div className="project-list__rows">
          {projects.map((project) => (
            <article
              key={project.id}
              className={`project-row ${project.id === activeId ? "is-active" : ""}`}
            >
              <button
                type="button"
                className="project-row__select"
                aria-pressed={project.id === activeId}
                onClick={() => onSelect(project.id)}
              >
                <strong>
                  {project.machineId && (
                    <Server size={13} aria-hidden="true" style={{ marginRight: 5, verticalAlign: "-2px" }} />
                  )}
                  {project.name}
                </strong>
                <code>{project.machineId ? t`원격 · ${project.root}` : project.root}</code>
                <small>
                  {project.machineId
                    ? t("원격 머신")
                    : project.repository
                      ? t("Git 레포")
                      : t("Git 레포 아님")}{" "}
                  {t("· 세션")} {project.sessions.length}
                  {t("개")}{" "}
                </small>
              </button>
              {project.machineId ? (
                onOpenRemoteFiles ? (
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => onOpenRemoteFiles(project.machineId!, project.name)}
                  >
                    <FolderOpen size={14} /> {t("원격 파일 보기")}{" "}
                  </button>
                ) : (
                  <span className="project-row__hint">{t("원격 머신 세션")}</span>
                )
              ) : project.repository ? (
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => onOpenRepository(project.id)}
                >
                  <FolderGit2 size={14} /> {t("레포 보기")}{" "}
                </button>
              ) : (
                <span className="project-row__hint">
                  {t("Git 레포가 아니라 레포 화면이 없습니다")}{" "}
                </span>
              )}
            </article>
          ))}
        </div>
      )}
    </main>
  );
}
