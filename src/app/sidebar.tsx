import { capabilitiesOf, runsInTerminal } from "../../shared/agent-contract";
import type { AppUpdateStatus } from "../../shared/app-update";
import type { ModelUsageDesktopBridge } from "../../shared/model-usage";
import type {
  MachineConnectionStatus,
  RemoteMachineSummary,
  RemoteTerminalSummary,
} from "../../shared/mesh-ipc";
import type { AgentSession } from "../backend/types";
import {
  ChevronRight,
  Download,
  ExternalLink,
  EyeOff,
  FileDown,
  FolderGit2,
  FolderOpen,
  GitCompare,
  GitFork,
  Inbox,
  Laptop,
  Layers,
  MessageSquare,
  Pencil,
  PanelLeftClose,
  Plug,
  PlugZap,
  Plus,
  RotateCcw,
  Server,
  Settings,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  parallelStateLabel,
  sessionTitleText,
  statusLabel,
} from "./format";
import type { ParallelGroup } from "../../shared/parallel-run";
import { AgentMark } from "./agent-mark";
import { Dropdown } from "./primitives";
import {
  SessionSearchField,
  useCompactSidebarLayout,
} from "./sidebar-chrome";
import { UsageFooter } from "./usage-footer";
import "./compact-sidebar.css";
import { ALL_PROJECTS_ID } from "./project-model";
import type { ProjectGroup } from "./project-model";
import { sidebarToggleLabel } from "./sidebar-layout";
import { sessionListModel } from "./sidebar-model";
import type {
  SessionFamilySummary,
  SessionGrouping,
  SessionProjectRef,
  SessionRowNode,
  SessionSectionKind,
} from "./sidebar-model";
import { t, useLanguage } from "../i18n";

function machineStatusLabel(status: MachineConnectionStatus): string {
  if (status === "connected") return t("연결됨");
  if (status === "connecting") return t("연결 중…");
  if (status === "error") return t("연결 오류");
  return t("오프라인");
}

/** What a closed family reports instead of the rows it is holding back. */
function familySummaryLabel(
  hidden: number,
  summary: SessionFamilySummary | null,
  noun = "Fork",
): string {
  const counts = [
    summary?.failed ? `Failed ${summary.failed}` : "",
    summary?.unread ? `Unread ${summary.unread}` : "",
    summary?.working ? `Working ${summary.working}` : "",
  ].filter(Boolean);
  return [`${noun} ${hidden} hidden`, ...counts].join(" · ");
}

/** A Best-of-N group's own row: it opens the comparison, its attempts nest below. */
export function ParallelGroupRow({
  group,
  updatedAt,
  shortcutNumber,
  selected,
  compact = false,
  hidden,
  hiddenSummary,
  familyOpen,
  onToggleFamily,
  onOpen,
}: {
  group: ParallelGroup;
  updatedAt: string;
  shortcutNumber?: number;
  selected: boolean;
  compact?: boolean;
  hidden: number;
  hiddenSummary: SessionFamilySummary | null;
  familyOpen: boolean;
  onToggleFamily: () => void;
  onOpen: () => void;
}) {
  return (
    <div
      className={`session-row session-row--parallel ${selected ? "is-selected" : ""}`}
      role="button"
      tabIndex={0}
      data-depth={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onOpen();
      }}
      aria-pressed={selected}
    >
      <span className="session-row__copy">
        <span className="session-row__topline">
          <strong title={compact ? sessionTitleText(group.title) : undefined}>
            {sessionTitleText(group.title)}
          </strong>
          <time>{updatedAt}</time>
        </span>
        <span className="session-row__subtitle">
          <GitCompare size={11} aria-hidden="true" />{" "}
          {t`병렬 ${group.attempts.length}개`} · {parallelStateLabel(group.state)}
        </span>
      </span>
      <span className="session-row__meta">
        <button
          type="button"
          className="session-family-toggle"
          aria-expanded={familyOpen}
          aria-label={familySummaryLabel(hidden, hiddenSummary, "Attempt")}
          title={familySummaryLabel(hidden, hiddenSummary, "Attempt")}
          onClick={(event) => {
            event.stopPropagation();
            onToggleFamily();
          }}
        >
          <span aria-hidden="true">{familyOpen ? "▾" : "▸"}</span>
          {hidden > 0 && <em>{hidden}</em>}
        </button>
        {shortcutNumber !== undefined && <kbd>⌘{shortcutNumber}</kbd>}
      </span>
    </div>
  );
}

/**
 * The selector's rows: 전체 프로젝트 first, then local projects, then remote machines.
 *
 * Two repositories can share a directory name, so duplicated local names carry their
 * parent directory; remote machine entries are clearly prefixed so they never masquerade
 * as local folders.
 */
export function projectSelectorOptions(projects: readonly ProjectGroup[]): {
  value: string;
  label: string;
}[] {
  const seen = new Map<string, number>();
  for (const project of projects) {
    if (!project.machineId) {
      seen.set(project.name, (seen.get(project.name) ?? 0) + 1);
    }
  }
  return [
    { value: ALL_PROJECTS_ID, label: t("전체 프로젝트") },
    ...projects.map((project) => ({
      value: project.id,
      label: project.machineId
        ? t`원격: ${project.name}`
        : (seen.get(project.name) ?? 0) > 1
          ? `${project.name} (${parentDirectoryName(project.root)})`
          : project.name,
    })),
  ];
}

/** The directory above a path, or the path itself when it has no parent. */
function parentDirectoryName(root: string): string {
  const parts = root.split("/").filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2]! : root;
}

/**
 * Escape belongs to whichever inline editor is open: it closes that field instead
 * of reaching the app-wide Escape handler, which would cancel the session running
 * under the field the user is still typing in.
 */
export function consumeEscapeKey(event: {
  key: string;
  preventDefault: () => void;
  stopPropagation: () => void;
}): boolean {
  if (event.key !== "Escape" && event.key !== "Esc") return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export interface SessionRowProps {
  session: AgentSession;
  /** Live connection status of the session's remote machine, when known. */
  machineStatus?: MachineConnectionStatus;
  shortcutNumber?: number;
  selected: boolean;
  renaming: boolean;
  renameValue: string;
  /** The compact rail: one line per row, with the agent worn at its start. */
  compact?: boolean;
  /** Set where the section header already says it: a subtitle repeating the project name. */
  hideSubtitle?: boolean;
  /** Nesting depth under a family head: 0 for a root row. */
  depth?: number;
  /** Set on a family head: the rows it is holding back while it is closed. */
  hidden?: number;
  hiddenSummary?: SessionFamilySummary | null;
  /** Set on a family head: opens and closes the forks under it. */
  familyOpen?: boolean;
  onToggleFamily?: () => void;
  onSelect: () => void;
  onContextMenu: (event: ReactMouseEvent) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
}

export function SessionRow({
  session,
  machineStatus,
  shortcutNumber,
  selected,
  renaming,
  renameValue,
  compact = false,
  hideSubtitle = false,
  depth = 0,
  hidden = 0,
  hiddenSummary = null,
  familyOpen,
  onToggleFamily,
  onSelect,
  onContextMenu,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
}: SessionRowProps) {
  const stateLabel = statusLabel(session.status, session.phase);
  const unreadMark = session.unread && !selected;
  const isRemote = Boolean(session.machineId);
  const subtitleText = hideSubtitle ? "" : session.subtitle;
  const remoteOffline =
    isRemote && (machineStatus === "disconnected" || machineStatus === "error");
  const remoteLabel = session.machineName?.trim() || session.machineId;
  return (
    <div
      className={`session-row ${selected ? "is-selected" : ""} ${
        depth > 0 ? "session-row--nested" : ""
      } ${isRemote ? "session-row--remote" : ""} ${
        remoteOffline ? "is-remote-offline" : ""
      }`}
      role="button"
      tabIndex={0}
      data-depth={depth}
      data-remote={isRemote ? "true" : undefined}
      onClick={() => {
        if (!renaming) onSelect();
      }}
      onContextMenu={onContextMenu}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!renaming) onSelect();
      }}
      aria-pressed={selected}
    >
      {compact && (
        <span
          className="session-row__agent"
          {...(session.agentKind === "shell"
            ? { role: "img" as const, "aria-label": t("터미널 세션") }
            : { "aria-hidden": true as const })}
        >
          <AgentMark agentKind={session.agentKind} size={13} />
        </span>
      )}
      <span className="session-row__copy">
        <span className="session-row__topline">
          {renaming ? (
            <input
              className="session-rename-input"
              value={renameValue}
              autoFocus
              onChange={(event) => onRenameChange(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onBlur={onRenameCommit}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") onRenameCommit();
                if (consumeEscapeKey(event)) onRenameCancel();
              }}
            />
          ) : (
            <strong title={compact ? sessionTitleText(session.title) : undefined}>
              {sessionTitleText(session.title)}
            </strong>
          )}
          {session.usagePending ? (
            <span
              className="session-context-usage session-context-usage--pending"
              aria-label={t("컨텍스트 사용량 계산 중")}
              title={t("컨텍스트 사용량 계산 중")}
            >
              ?
            </span>
          ) : (
            session.usagePercent !== undefined && (
              <span className="session-context-usage">
                {session.usagePercent.toFixed(1)}%
              </span>
            )
          )}
          <time>{session.updatedAt}</time>
        </span>
        <span className="session-row__subtitle">
          {isRemote && remoteLabel && (
            <span
              className={`session-row__machine-chip${
                machineStatus ? ` is-${machineStatus}` : ""
              }`}
              title={
                machineStatus
                  ? `${remoteLabel} · ${machineStatusLabel(machineStatus)}`
                  : remoteLabel
              }
            >
              <Server size={10} aria-hidden="true" />
              <span>{remoteLabel}</span>
            </span>
          )}
          {subtitleText && (
            <span className="session-row__subtitle-text">{subtitleText}</span>
          )}
        </span>
      </span>
      <span className="session-row__meta">
        {onToggleFamily && (
          <button
            type="button"
            className="session-family-toggle"
            aria-expanded={familyOpen}
            aria-label={familySummaryLabel(hidden, hiddenSummary)}
            title={familySummaryLabel(hidden, hiddenSummary)}
            onClick={(event) => {
              event.stopPropagation();
              onToggleFamily();
            }}
          >
            <span aria-hidden="true">{familyOpen ? "▾" : "▸"}</span>
            {hidden > 0 && <em>{hidden}</em>}
          </button>
        )}
        {isRemote ? (
          <span
            className={`session-remote-dot session-remote-dot--${machineStatus ?? "disconnected"}`}
            role="img"
            aria-label={
              machineStatus ? machineStatusLabel(machineStatus) : t("원격 터미널")
            }
            title={
              machineStatus
                ? `${remoteLabel ?? t("원격 머신")} · ${machineStatusLabel(machineStatus)}`
                : t("원격 터미널")
            }
          />
        ) : session.agentKind === "shell" ? (
          <SquareTerminal
            className="session-row__terminal"
            size={13}
            role="img"
            aria-label={t("터미널 세션")}
          />
        ) : unreadMark && session.status === "idle" && session.phase !== "compacting" ? (
          // One mark per row: a resting session with news shows the news in the
          // state dot's place rather than a grey dot with a blue one under it.
          <span className="unread-dot unread-dot--state" role="img" aria-label={t("새 활동")} title={t("새 활동")} />
        ) : (
          <span
            className={`session-state-dot session-state-dot--${session.phase === "compacting" ? "compacting" : session.status}`}
            role="img"
            aria-label={stateLabel}
            title={stateLabel}
          />
        )}
        {/* A remote row and a shell wear their machine/terminal mark above, so the
            compact rail adds the state those marks would otherwise hide. */}
        {compact &&
          (isRemote || session.agentKind === "shell") &&
          (session.status !== "idle" || session.phase === "compacting") && (
            <span
              className={`session-state-dot session-state-dot--${session.phase === "compacting" ? "compacting" : session.status}`}
              role="img"
              aria-label={stateLabel}
              title={stateLabel}
            />
          )}
        {shortcutNumber !== undefined && <kbd>⌘{shortcutNumber}</kbd>}
        {/* A working, waiting or failed agent row already says something is
            happening; only the machine and terminal marks leave room for news. */}
        {unreadMark && (isRemote || session.agentKind === "shell") && (
          <span className="unread-dot" role="img" aria-label={t("새 활동")} title={t("새 활동")} />
        )}
      </span>
    </div>
  );
}

export interface SidebarProps {
  sessions: AgentSession[];
  selectedId: string | null;
  /** Every project (and remote machine) the rail can filter by, in selector order. */
  projects: ProjectGroup[];
  /** The active selector value: `ALL_PROJECTS_ID`, a project root, or `remote:<machineId>`. */
  projectId: string;
  onProjectChange: (projectId: string) => void;
  /** Opens the repository screen; only offered for one selected local project. */
  onOpenRepository: () => void;
  /** Opens the project list, which is what 전체 프로젝트 can offer instead. */
  onOpenProjects: () => void;
  /** Sessions across every project that wait on the user or finished unseen. */
  inboxCount: number;
  inboxOpen: boolean;
  onToggleInbox: () => void;
  /** Right-click helpers: the browsable GitHub page and the local folder. */
  onOpenProjectGithub: () => void;
  onOpenProjectFolder: () => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onSearchOpen: () => void;
  onSelect: (sessionId: string) => void;
  /**
   * What the rail offers is what it is given: a callback a backend cannot honour (a phone cannot start,
   * rename, fork, resume, delete or hide a session) is left out, and the button or menu item for it is not
   * drawn, instead of being drawn to answer "desktop only".
   */
  /** Opens the new-session dialog, in the given project root when one is named. */
  onCreate?: (workspace?: string) => void;
  onFork?: (session: AgentSession) => void;
  onResume?: (session: AgentSession) => void;
  onRename?: (sessionId: string, title: string) => void;
  onDelete?: (session: AgentSession) => void;
  onHide?: (session: AgentSession) => void;
  /** Saves a session as an HTML page, where its runtime can (omp's chat). */
  onExportHtml?: (session: AgentSession) => void;
  /** Opens the settings window; absent where the window has none to open (a phone). */
  onSettings?: () => void;
  /** Where the rings read the limits when the window has no desktop bridge of its own (a phone). */
  usage?: ModelUsageDesktopBridge;
  /** A newer Peacock release; the footer offers to install it beside Settings. */
  appUpdate?: AppUpdateStatus;
  onInstallAppUpdate?: () => void;
  installingAppUpdate?: boolean;
  /** Best-of-N groups whose attempts the rail nests under one row. */
  parallelGroups?: readonly ParallelGroup[];
  /** The group the comparison view is showing, so its row reads as selected. */
  openParallelGroupId?: string | null;
  onOpenParallelGroup?: (groupId: string) => void;
  grouping: SessionGrouping;
  onGroupingChange: (grouping: SessionGrouping) => void;
  /** Set when the rail sections by project or machine; the shell numbers ⌘ digits from it too. */
  projectOf?: (session: AgentSession) => SessionProjectRef | undefined;
  collapsedProjects: ReadonlySet<string>;
  onToggleProject: (projectId: string) => void;
  /** Paired remote mesh machines for live status dots and quick remote actions. */
  remoteMachines?: readonly RemoteMachineSummary[];
  /** Opens a new remote terminal or attaches an existing one on a paired machine. */
  onOpenRemoteTerminal?: (machineId: string, terminalAddress?: string) => void;
  /** Lists live terminals currently running on a paired machine for quick attach. */
  onListRemoteTerminals?: (machineId: string) => Promise<RemoteTerminalSummary[]>;
  /** Connects or reconnects a paired remote machine. */
  onConnectMachine?: (machineId: string) => void;
  /** Disconnects a paired remote machine. */
  onDisconnectMachine?: (machineId: string) => void;
  /** Opens the remote file viewer scoped to a paired machine. */
  onOpenRemoteFiles?: (machineId: string, machineName: string) => void;
  /** Folds the sidebar away; the button for it sits in the row the macOS window buttons are in. */
  onToggleSidebar?: () => void;
}

/**
 * The session list.
 *
 * Memoized because a streamed transcript chunk changes state the shell owns, which
 * re-runs every child. The shell keeps every callback prop stable for this to hold.
 */
function SidebarView({
  sessions,
  selectedId,
  projects,
  projectId,
  onProjectChange,
  onOpenRepository,
  onOpenProjects,
  inboxCount,
  inboxOpen,
  onToggleInbox,
  onOpenProjectGithub,
  onOpenProjectFolder,
  searchQuery,
  onSearchChange,
  onSearchOpen,
  onSelect,
  onCreate,
  onFork,
  onResume,
  onRename,
  onDelete,
  onHide,
  onExportHtml,
  onSettings,
  usage,
  appUpdate,
  onInstallAppUpdate,
  installingAppUpdate,
  parallelGroups,
  openParallelGroupId,
  onOpenParallelGroup,
  grouping,
  onGroupingChange,
  projectOf,
  collapsedProjects,
  onToggleProject,
  remoteMachines = [],
  onOpenRemoteTerminal,
  onListRemoteTerminals,
  onConnectMachine,
  onDisconnectMachine,
  onOpenRemoteFiles,
  onToggleSidebar,
}: SidebarProps) {
  useLanguage();
  /** `<html data-layout="compact">` on a desktop window: one search field, drawn in the footer. */
  const compact = useCompactSidebarLayout();
  const [contextMenu, setContextMenu] = useState<
    | { kind: "session"; session: AgentSession; x: number; y: number }
    | { kind: "project"; x: number; y: number }
    | null
  >(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [collapsedFamilies, setCollapsedFamilies] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [remoteTerminalPicker, setRemoteTerminalPicker] = useState<{
    machineId: string;
    loading: boolean;
    terminals: RemoteTerminalSummary[];
    error?: string;
  } | null>(null);

  const machinesById = useMemo(
    () => new Map(remoteMachines.map((machine) => [machine.id, machine])),
    [remoteMachines],
  );

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === projectId) ?? null,
    [projects, projectId],
  );
  const selectedRemoteMachineId = selectedProject?.machineId;

  const hasRemoteContext =
    remoteMachines.length > 0 ||
    sessions.some((session) => Boolean(session.machineId)) ||
    grouping === "machine";

  const model = useMemo(
    () =>
      sessionListModel(sessions.filter((session) => session.status !== "unknown"), {
        expanded: expandedGroups,
        collapsedFamilies,
        selectedId,
        parallelGroups,
        projectOf,
        collapsedProjects,
      }),
    [sessions, expandedGroups, collapsedFamilies, selectedId, parallelGroups, projectOf, collapsedProjects],
  );

  const shortcutNumbers = new Map(
    model.shortcuts.map((session, index) => [session.id, index + 1]),
  );

  // Paired machines that don't already have their own remote-machine section header in `model.groups`.
  const sectionMachineIds = useMemo(
    () =>
      new Set(
        model.groups
          .map((group) => group.project?.machineId)
          .filter((id): id is string => Boolean(id)),
      ),
    [model.groups],
  );
  const idleRemoteMachines = useMemo(
    () =>
      projectId === ALL_PROJECTS_ID
        ? remoteMachines.filter((machine) => !sectionMachineIds.has(machine.id))
        : [],
    [projectId, remoteMachines, sectionMachineIds],
  );

  function toggleGroup(id: string): void {
    setExpandedGroups((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleFamily(headId: string): void {
    setCollapsedFamilies((current) => {
      const next = new Set(current);
      if (next.has(headId)) next.delete(headId);
      else next.add(headId);
      return next;
    });
  }

  function toggleRemoteTerminalPicker(machineId: string): void {
    if (!onListRemoteTerminals) return;
    if (remoteTerminalPicker?.machineId === machineId) {
      setRemoteTerminalPicker(null);
      return;
    }
    setRemoteTerminalPicker({ machineId, loading: true, terminals: [] });
    void onListRemoteTerminals(machineId).then(
      (terminals) => {
        setRemoteTerminalPicker((current) =>
          current?.machineId === machineId
            ? { machineId, loading: false, terminals }
            : current,
        );
      },
      (error: unknown) => {
        setRemoteTerminalPicker((current) =>
          current?.machineId === machineId
            ? {
                machineId,
                loading: false,
                terminals: [],
                error: error instanceof Error ? error.message : t("원격 터미널 목록을 불러오지 못했습니다"),
              }
            : current,
        );
      },
    );
  }

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  function beginRename(session: AgentSession): void {
    setContextMenu(null);
    setRenamingId(session.id);
    setRenameValue(session.title);
  }

  function commitRename(): void {
    if (!renamingId) return;
    const sessionId = renamingId;
    const value = renameValue.trim();
    setRenamingId(null);
    if (value) onRename?.(sessionId, value);
  }

  // What a session's context menu holds, decided once so the menu is never opened empty and never
  // draws an entry the rail was given no way to honour.
  const offersFork = (session: AgentSession): boolean => Boolean(onFork) && capabilitiesOf(session).fork;
  const offersResume = (session: AgentSession): boolean => Boolean(onResume) && session.attachment !== "attached";
  const offersExport = (session: AgentSession): boolean => Boolean(onExportHtml) && capabilitiesOf(session).exportHtml;
  const offersHide = (session: AgentSession): boolean =>
    Boolean(onHide) &&
    !runsInTerminal(session) &&
    session.runtime !== "omp-rpc" &&
    session.runtime !== "antigravity-acp";
  const offersMachineActions = (session: AgentSession): boolean =>
    Boolean(session.machineId) &&
    Boolean(
      onOpenRemoteTerminal ||
        onOpenRemoteFiles ||
        (machinesById.get(session.machineId!)?.status === "connected" ? onDisconnectMachine : onConnectMachine),
    );
  const offersSessionMenu = (session: AgentSession): boolean =>
    offersMachineActions(session) ||
    offersFork(session) ||
    offersResume(session) ||
    Boolean(onRename) ||
    offersExport(session) ||
    Boolean(onDelete) ||
    offersHide(session);

  function renderNode(
    node: SessionRowNode,
    section?: { kind?: SessionSectionKind },
    sectionName?: string,
  ) {
    const { session, parallelGroup } = node;
    // The compact project section already names the project; a row whose subtitle is
    // that same name would say it again in every line.
    const hideSubtitle =
      compact &&
      section?.kind === "project" &&
      sectionName !== undefined &&
      session.subtitle.trim() === sectionName.trim();
    if (parallelGroup)
      return (
        <ParallelGroupRow
          key={session.id}
          group={parallelGroup}
          updatedAt={session.updatedAt}
          shortcutNumber={shortcutNumbers.get(session.id)}
          selected={openParallelGroupId === parallelGroup.id}
          compact={compact}
          hidden={node.hidden}
          hiddenSummary={node.hiddenSummary}
          familyOpen={!collapsedFamilies.has(session.id)}
          onToggleFamily={() => toggleFamily(session.id)}
          onOpen={() => onOpenParallelGroup?.(parallelGroup.id)}
        />
      );
    const machineStatus = session.machineId
      ? machinesById.get(session.machineId)?.status
      : undefined;
    return (
      <SessionRow
        key={session.id}
        session={session}
        machineStatus={machineStatus}
        shortcutNumber={shortcutNumbers.get(session.id)}
        selected={session.id === selectedId}
        renaming={session.id === renamingId}
        renameValue={renameValue}
        compact={compact}
        hideSubtitle={hideSubtitle}
        depth={node.depth}
        hidden={node.hidden}
        hiddenSummary={node.hiddenSummary}
        familyOpen={!collapsedFamilies.has(session.id)}
        onToggleFamily={
          node.familyHead ? () => toggleFamily(session.id) : undefined
        }
        onSelect={() => onSelect(session.id)}
        onContextMenu={(event) => {
          // nothing to offer: the browser's own menu is not ours to take away
          if (!offersSessionMenu(session)) return;
          event.preventDefault();
          onSelect(session.id);
          setContextMenu({
            kind: "session",
            session,
            x: event.clientX,
            y: event.clientY,
          });
        }}
        onRenameChange={setRenameValue}
        onRenameCommit={commitRename}
        onRenameCancel={() => setRenamingId(null)}
      />
    );
  }

  function renderRemotePicker(machineId: string) {
    if (remoteTerminalPicker?.machineId !== machineId) return null;
    return (
      <div className="sidebar-remote-picker" role="region" aria-label={t("원격 터미널 목록")}>
        {remoteTerminalPicker.loading ? (
          <p className="sidebar-remote-picker__empty">{t("불러오는 중…")}</p>
        ) : remoteTerminalPicker.error ? (
          <p className="sidebar-remote-picker__error">{remoteTerminalPicker.error}</p>
        ) : remoteTerminalPicker.terminals.length === 0 ? (
          <p className="sidebar-remote-picker__empty">{t("실행 중인 원격 터미널이 없습니다")}</p>
        ) : (
          remoteTerminalPicker.terminals.map((term) => (
            <button
              key={term.address}
              type="button"
              className="sidebar-remote-picker__row"
              onClick={() => {
                setRemoteTerminalPicker(null);
                onOpenRemoteTerminal?.(machineId, term.address);
              }}
            >
              <SquareTerminal size={12} aria-hidden="true" />
              <span className="sidebar-remote-picker__title">
                {term.title || term.address}
              </span>
              <small>{term.cwd || "~"}</small>
            </button>
          ))
        )}
      </div>
    );
  }

  function renderMachineHeaderActions(
    machineId: string,
    machineName: string,
    status: MachineConnectionStatus,
  ) {
    return (
      <span className="sidebar-machine-actions">
        {onListRemoteTerminals && (
          <button
            type="button"
            className={`sidebar-machine-btn${
              remoteTerminalPicker?.machineId === machineId ? " is-active" : ""
            }`}
            title={t("실행 중인 원격 터미널 연결")}
            aria-label={t("실행 중인 원격 터미널 연결")}
            onClick={(event) => {
              event.stopPropagation();
              toggleRemoteTerminalPicker(machineId);
            }}
          >
            <SquareTerminal size={12} />
          </button>
        )}
        {onOpenRemoteFiles && (
          <button
            type="button"
            className="sidebar-machine-btn"
            title={t("원격 파일 보기")}
            aria-label={t("원격 파일 보기")}
            onClick={(event) => {
              event.stopPropagation();
              onOpenRemoteFiles(machineId, machineName);
            }}
          >
            <FolderOpen size={12} />
          </button>
        )}
        {status !== "connected" && onConnectMachine && (
          <button
            type="button"
            className="sidebar-machine-btn"
            title={t("머신 연결")}
            aria-label={t("머신 연결")}
            onClick={(event) => {
              event.stopPropagation();
              onConnectMachine(machineId);
            }}
          >
            <PlugZap size={12} />
          </button>
        )}
        {onOpenRemoteTerminal && (
          <button
            type="button"
            className="sidebar-machine-btn"
            title={t("새 원격 터미널")}
            aria-label={t("새 원격 터미널")}
            onClick={(event) => {
              event.stopPropagation();
              onOpenRemoteTerminal(machineId);
            }}
          >
            <Plus size={12} />
          </button>
        )}
      </span>
    );
  }

  const groupingOptions = hasRemoteContext
    ? ([
        ["project", t("프로젝트")],
        ["status", t("상태")],
        ["machine", t("머신")],
      ] as const)
    : ([
        ["project", t("프로젝트")],
        ["status", t("상태")],
      ] as const);

  return (
    <aside className="sidebar">
      <div className="sidebar-titlebar">
        <div className="window-drag-region" aria-hidden="true" />
        {onToggleSidebar && (
          <button
            type="button"
            className="icon-button sidebar-collapse"
            title={sidebarToggleLabel(true)}
            aria-label={sidebarToggleLabel(true)}
            onClick={onToggleSidebar}
          >
            <PanelLeftClose size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* without the + button the grid has one column fewer, or the search field stops short of the edge */}
      <div
        className={[
          "sidebar-actions",
          !onCreate && "sidebar-actions--no-create",
          compact && "sidebar-actions--compact",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {/* the compact rail gives the search field the footer, where Tern draws its filter */}
        {!compact && (
          <SessionSearchField
            query={searchQuery}
            onChange={onSearchChange}
            onOpen={onSearchOpen}
          />
        )}
        <button
          className={`icon-button inbox-entry ${inboxOpen ? "is-active" : ""}`}
          type="button"
          title={t("Inbox (⌥⌘U)")}
          aria-label={t("Inbox (⌥⌘U)")}
          aria-pressed={inboxOpen}
          onClick={onToggleInbox}
        >
          <Inbox size={17} />
          {inboxCount > 0 && (
            <span className="inbox-entry__count" aria-hidden="true">
              {inboxCount > 99 ? "99+" : inboxCount}
            </span>
          )}
        </button>
        {onCreate && (
          <button
            className="icon-button"
            type="button"
            title={t("새 세션")}
            onClick={() => onCreate()}
          >
            <Plus size={18} />
          </button>
        )}
      </div>

      <div className="project-bar">
        <Dropdown
          value={projectId}
          options={projectSelectorOptions(projects)}
          onChange={onProjectChange}
          ariaLabel={t("프로젝트 선택")}
        />
        {selectedRemoteMachineId ? (
          <button
            type="button"
            className="project-entry"
            title={t("원격 파일 보기")}
            aria-label={t("원격 파일 보기")}
            onClick={() => {
              if (selectedProject && onOpenRemoteFiles) {
                onOpenRemoteFiles(selectedRemoteMachineId, selectedProject.name);
              }
            }}
          >
            <FolderOpen size={15} />
            <span>{t("원격 파일")}</span>
          </button>
        ) : (
          <button
            type="button"
            className="project-entry"
            title={
              projectId === ALL_PROJECTS_ID
                ? t("프로젝트 목록")
                : t("선택한 프로젝트의 레포 보기")
            }
            aria-label={
              projectId === ALL_PROJECTS_ID ? t("프로젝트 목록") : t("레포 보기")
            }
            onClick={
              projectId === ALL_PROJECTS_ID ? onOpenProjects : onOpenRepository
            }
            onContextMenu={
              projectId === ALL_PROJECTS_ID
                ? undefined
                : (event) => {
                    event.preventDefault();
                    setContextMenu({
                      kind: "project",
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }
            }
          >
            {projectId === ALL_PROJECTS_ID ? (
              <Layers size={15} />
            ) : (
              <FolderGit2 size={15} />
            )}
            <span>
              {projectId === ALL_PROJECTS_ID ? t("프로젝트 목록") : t("레포 보기")}
            </span>
          </button>
        )}
      </div>

      <div className="sidebar-scroll">
        {projectId === ALL_PROJECTS_ID && (sessions.length > 0 || remoteMachines.length > 0) && (
          <div className="session-grouping" role="radiogroup" aria-label={t("세션 묶기")}>
            {groupingOptions.map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={grouping === value}
                className={grouping === value ? "is-selected" : undefined}
                onClick={() => onGroupingChange(value)}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {model.pinned.length > 0 && (
          <section className="session-section">
            <header>
              <span>{t("고정됨")}</span>
            </header>
            {model.pinned.map((node) => renderNode(node))}
          </section>
        )}

        {model.groups.map((group) => {
          const machineId = group.project?.machineId;
          const machine = machineId ? machinesById.get(machineId) : undefined;
          const isRemoteSection = group.project?.kind === "remote-machine" && Boolean(machineId);
          const isLocalMachineSection = group.project?.kind === "local-machine";
          return (
            <section
              className={`session-section${group.project ? " session-section--project" : ""}${
                isRemoteSection ? " session-section--remote-machine" : ""
              }`}
              key={group.id}
            >
              {group.project ? (
                <header>
                  <button
                    type="button"
                    className="session-project-toggle"
                    aria-expanded={!group.project.collapsed}
                    title={
                      isRemoteSection && machine
                        ? `${group.label} · ${machineStatusLabel(machine.status)}`
                        : group.id.slice("project:".length)
                    }
                    onClick={() => onToggleProject(group.id.slice("project:".length))}
                  >
                    <ChevronRight size={12} aria-hidden />
                    {isRemoteSection ? (
                      <span
                        className={`session-remote-dot session-remote-dot--${machine?.status ?? "disconnected"}`}
                        aria-hidden="true"
                      />
                    ) : isLocalMachineSection ? (
                      <Laptop size={12} aria-hidden="true" />
                    ) : null}
                    <span>{group.label}</span>
                  </button>
                  {group.project.collapsed && group.project.working > 0 && (
                    <small className="session-project-working">
                      {t`작업 중 ${group.project.working}`}
                    </small>
                  )}
                  {compact && group.rows.length + group.overflow > 0 && (
                    <small
                      className="session-project-count"
                      title={t`세션 ${group.rows.length + group.overflow}개`}
                    >
                      {group.rows.length + group.overflow}
                    </small>
                  )}
                  {onCreate && !machineId && group.project.kind !== "local-machine" && (
                    <button
                      type="button"
                      className="session-project-add"
                      title={t`${group.label}에 새 세션`}
                      aria-label={t`${group.label}에 새 세션`}
                      onClick={() => onCreate(group.id.slice("project:".length))}
                    >
                      <Plus size={12} aria-hidden="true" />
                    </button>
                  )}
                  {isRemoteSection &&
                    machineId &&
                    renderMachineHeaderActions(
                      machineId,
                      group.label,
                      machine?.status ?? "disconnected",
                    )}
                </header>
              ) : (
                <header>
                  <span>{t(group.label)}</span>
                </header>
              )}
              {isRemoteSection && machineId && renderRemotePicker(machineId)}
              {group.rows.map((node) => renderNode(node, group.project, group.label))}
              {group.overflow > 0 && (
                <button
                  type="button"
                  className="session-more"
                  onClick={() => toggleGroup(group.id)}
                >
                  {expandedGroups.has(group.id)
                    ? t("접기")
                    : t`더 보기 (${group.overflow})`}
                </button>
              )}
            </section>
          );
        })}

        {idleRemoteMachines.length > 0 && (
          <section className="session-section session-section--remote-machines">
            <header>
              <span>{t("원격 머신")}</span>
            </header>
            {idleRemoteMachines.map((machine) => (
              <div key={machine.id} className="sidebar-machine-row-wrap">
                <div className="sidebar-machine-row">
                  <span
                    className={`session-remote-dot session-remote-dot--${machine.status}`}
                    role="img"
                    aria-label={machineStatusLabel(machine.status)}
                    title={machineStatusLabel(machine.status)}
                  />
                  <span className="sidebar-machine-row__name" title={machine.name}>
                    {machine.name}
                  </span>
                  {renderMachineHeaderActions(machine.id, machine.name, machine.status)}
                </div>
                {renderRemotePicker(machine.id)}
              </div>
            ))}
          </section>
        )}

        {sessions.some((session) => session.status === "unknown") && (
          <section className="session-section">
            <header>
              <span>{t("상태 확인 필요")}</span>
            </header>
            {sessions
              .filter((session) => session.status === "unknown")
              .map((session) =>
                renderNode({
                  session,
                  depth: 0,
                  familyHead: false,
                  hidden: 0,
                  hiddenSummary: null,
                }),
              )}
          </section>
        )}

        {sessions.length === 0 && remoteMachines.length === 0 && (
          <div className="sidebar-empty">
            {/* The icon says what is missing, not what to do about it: an empty rail has no
                conversation, an empty project has no folder's worth of them. The magnifier is the
                search field's, and nothing here was searched for (the rail is filtered by project,
                never by the query). */}
            <span className="sidebar-empty__icon" aria-hidden="true">
              {projectId === ALL_PROJECTS_ID ? <MessageSquare size={16} /> : <FolderOpen size={16} />}
            </span>
            <span>
              {projectId === ALL_PROJECTS_ID
                ? t("세션이 없습니다")
                : t("이 프로젝트에 세션이 없습니다")}
            </span>
            {projectId === ALL_PROJECTS_ID ? (
              onCreate && (
                <button type="button" className="sidebar-empty__new" onClick={() => onCreate()}>
                  <Plus size={14} aria-hidden="true" /> {t("새 세션")}
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => onProjectChange(ALL_PROJECTS_ID)}
              >
                {t("전체 프로젝트 보기")}{" "}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="sidebar-footer">
        <UsageFooter {...(usage ? { bridge: usage } : {})} />
        {appUpdate?.state === "available" && onInstallAppUpdate && (
          <button
            type="button"
            className="sidebar-update"
            title={t`${appUpdate.latestVersion}로 업데이트`}
            disabled={installingAppUpdate}
            onClick={onInstallAppUpdate}
          >
            <Download size={16} />
            <span>{installingAppUpdate ? t("업데이트 중…") : t("업데이트")}</span>
          </button>
        )}
        {onSettings && (
          <button type="button" title={t("설정")} onClick={onSettings}>
            <Settings size={16} />
            <span>{t("설정")}</span>
          </button>
        )}
        {compact && (
          <SessionSearchField
            query={searchQuery}
            onChange={onSearchChange}
            onOpen={onSearchOpen}
          />
        )}
      </div>
      {contextMenu && (
        <div
          className="session-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {contextMenu.kind === "project" ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  onOpenProjectGithub();
                }}
              >
                <ExternalLink size={14} /> {t("GitHub에서 열기")}{" "}
              </button>
              <button
                type="button"
                onClick={() => {
                  setContextMenu(null);
                  onOpenProjectFolder();
                }}
              >
                <FolderOpen size={14} /> {t("로컬 폴더 열기")}{" "}
              </button>
            </>
          ) : (
            <>
              {contextMenu.session.machineId && (
                <>
                  {onOpenRemoteTerminal && (
                    <button
                      type="button"
                      onClick={() => {
                        const machineId = contextMenu.session.machineId!;
                        setContextMenu(null);
                        onOpenRemoteTerminal(machineId);
                      }}
                    >
                      <Plus size={14} /> {t("새 원격 터미널")}{" "}
                    </button>
                  )}
                  {onOpenRemoteFiles && (
                    <button
                      type="button"
                      onClick={() => {
                        const machineId = contextMenu.session.machineId!;
                        const machineName =
                          contextMenu.session.machineName || machineId;
                        setContextMenu(null);
                        onOpenRemoteFiles(machineId, machineName);
                      }}
                    >
                      <FolderOpen size={14} /> {t("원격 파일 보기")}{" "}
                    </button>
                  )}
                  {machinesById.get(contextMenu.session.machineId)?.status ===
                  "connected"
                    ? onDisconnectMachine && (
                        <button
                          type="button"
                          onClick={() => {
                            const machineId = contextMenu.session.machineId!;
                            setContextMenu(null);
                            onDisconnectMachine(machineId);
                          }}
                        >
                          <Plug size={14} /> {t("머신 연결 끊기")}{" "}
                        </button>
                      )
                    : onConnectMachine && (
                        <button
                          type="button"
                          onClick={() => {
                            const machineId = contextMenu.session.machineId!;
                            setContextMenu(null);
                            onConnectMachine(machineId);
                          }}
                        >
                          <PlugZap size={14} /> {t("머신 다시 연결")}{" "}
                        </button>
                      )}
                </>
              )}
              {offersFork(contextMenu.session) && (
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    onFork?.(contextMenu.session);
                  }}
                >
                  <GitFork size={14} /> {t("현재 상태에서 포크")}{" "}
                </button>
              )}
              {offersResume(contextMenu.session) && (
                <button
                  type="button"
                  onClick={() => {
                    const session = contextMenu.session;
                    setContextMenu(null);
                    onResume?.(session);
                  }}
                >
                  <RotateCcw size={14} /> {t("세션 이어서 진행")}{" "}
                </button>
              )}
              {onRename && (
                <button
                  type="button"
                  onClick={() => beginRename(contextMenu.session)}
                >
                  <Pencil size={14} /> {t("이름 변경")}{" "}
                </button>
              )}
              {offersExport(contextMenu.session) && (
                <button
                  type="button"
                  onClick={() => {
                    const session = contextMenu.session;
                    setContextMenu(null);
                    onExportHtml?.(session);
                  }}
                >
                  <FileDown size={14} /> {t("HTML로 내보내기")}{" "}
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  className="is-danger"
                  onClick={() => {
                    setContextMenu(null);
                    onDelete(contextMenu.session);
                  }}
                >
                  <Trash2 size={14} /> {t("삭제")}{" "}
                </button>
              )}
              {offersHide(contextMenu.session) && (
                <button
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    onHide?.(contextMenu.session);
                  }}
                >
                  <EyeOff size={14} /> {t("목록에서 숨기기")}{" "}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </aside>
  );
}

export const Sidebar = memo(SidebarView);
