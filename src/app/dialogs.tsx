import type { GlobalSearchResult, ProductivityDesktopBridge } from "../../shared/productivity-ipc";
import {
  sessionSearchTerms,
  withoutSessionHits,
  type MatchPreview,
  type SessionSearchField,
  type SessionSearchHit,
} from "../../shared/session-search";
import type {
  AgentKindId,
  AgentPreferencesMap,
  HistorySession,
  ImageAttachment,
  NewSessionChoice,
  SessionSurface,
  SessionWorkLink,
  WorktreePull,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import { initialAgent } from "./agent-choice";
import { ANTIGRAVITY_MODES, CLAUDE_PERMISSION_MODES, OMP_APPROVAL_MODES, type AgentLaunchOptions } from "../../shared/agent-launch";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import type { NewSessionPrefill, WorkspaceInspection } from "../../shared/settings-ipc";
import type { RemoteSessionRoot } from "../../shared/remote-mobile";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import {
  FileSearch,
  FolderOpen,
  Plus,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { t } from "../i18n";
import { AgentMark } from "./agent-mark";
import { filterSearchActions, type SearchAction } from "./search-actions";
import { directoryName, sessionTitleText } from "./format";
import { Dropdown } from "./primitives";
import "./phone-sheets.css";

export type { SearchAction } from "./search-actions";


/** What a new session opens: GJC in the app, or a terminal for any other agent. */
export type NewSessionKind = "gjc" | "terminal";

export interface NewSessionInput {
  title: string;
  workspace: string;
  /** Unset means a GJC conversation. */
  kind?: NewSessionKind;
  /** A terminal session's agent; unset means a shell. */
  agentKind?: AgentKindId;
  /** The screen a terminal agent's session opens on. */
  surface?: SessionSurface;
  /** What a terminal agent starts with: the settings' defaults, with the dialog's permission mode. */
  launch?: AgentLaunchOptions;
  /** The dialog chose this agent and screen: it comes first next time. */
  remember?: boolean;
  isolation?: "workspace" | "worktree";
  worktreeBranch?: string;
  worktreeBranchExisting?: boolean;
  worktreePull?: WorktreePull;
  workLink?: SessionWorkLink;
  initialPrompt?: string;
  initialImages?: ImageAttachment[];
}

export interface NewSessionDialogProps {
  defaultWorkspace: string;
  prefill?: NewSessionPrefill;
  /**
   * The agent and screen last chosen. Unset until one is chosen: then the first
   * installed of Claude Code, omp, codex and GJC comes first. A prefilled request,
   * such as a CI fix or a quick-input prompt, is GJC work and always opens GJC.
   */
  choice?: NewSessionChoice;
  /** Each agent's new-session defaults (model, effort, permission mode) from the settings. */
  agentDefaults?: AgentPreferencesMap;
  /** Whether the backend runs terminal sessions (the desktop's GJC backend); otherwise only GJC is offered. */
  terminalSessions?: boolean;
  /**
   * The only folders a session may start in, when the host decides them (a phone, design M5).
   * The folder is then picked from this list, in place of the system picker, and the session
   * always works in the folder itself: a phone does not make worktrees.
   */
  loadWorkspaceChoices?: () => Promise<RemoteSessionRoot[]>;
  onCancel: () => void;
  /** A promise keeps the dialog open until it settles; a rejection is shown in it. */
  onCreate: (input: NewSessionInput) => void | Promise<void>;
}

/** The permission modes the dialog offers for an agent; empty for one that takes none. */
function permissionModes(agentKind: AgentKindId): readonly string[] {
  if (agentKind === "claude") return CLAUDE_PERMISSION_MODES;
  if (agentKind === "omp") return OMP_APPROVAL_MODES;
  if (agentKind === "antigravity") return ANTIGRAVITY_MODES;
  return [];
}

export function NewSessionDialog({
  defaultWorkspace,
  prefill,
  choice,
  agentDefaults = {},
  terminalSessions = false,
  loadWorkspaceChoices,
  onCancel,
  onCreate,
}: NewSessionDialogProps) {
  const defaultTitle = t("새 세션");
  const terminalBridge = window.agentControlDesktop?.terminal;
  // A request handed over with a prompt, screenshots, or a branch that must exist (an issue's,
  // a pull request's) is GJC's: only GJC takes them. A folder alone (a project's 새 세션), even
  // in a worktree of its own, opens in any agent installed here, when the backend runs
  // terminal sessions (not a remote device, not the sample data). The last choice comes first.
  const gjcOnly = Boolean(
    prefill &&
      (prefill.prompt?.trim() ||
        (prefill.images?.length ?? 0) > 0 ||
        prefill.worktreeBranchExisting ||
        prefill.worktreePull ||
        prefill.workLink ||
        prefill.mainCheckout),
  );
  const canPick = !gjcOnly && terminalSessions && typeof terminalBridge?.listAgents === "function";
  const [agents, setAgents] = useState<AgentAvailability[]>([]);
  const [agentKind, setAgentKind] = useState<AgentKindId>(!canPick ? "gjc" : (choice?.agentKind ?? "gjc"));
  const [surface, setSurface] = useState<SessionSurface>(choice?.surface ?? "chat");
  const [permissionMode, setPermissionMode] = useState<string>(
    choice ? (agentDefaults[choice.agentKind]?.launch?.permissionMode ?? "") : "",
  );
  const terminal = agentKind !== "gjc" && !gjcOnly;
  const [title, setTitle] = useState(prefill?.title || defaultTitle);
  const [workspace, setWorkspace] = useState(
    prefill?.workspace || defaultWorkspace,
  );
  // What the user or the request chose; until then the project's own default decides.
  const [pickedIsolation, setIsolation] = useState<"workspace" | "worktree" | undefined>(
    prefill?.isolation,
  );
  const [worktreeBranch, setWorktreeBranch] = useState(
    prefill?.worktreeBranch ?? "",
  );
  const [choosing, setChoosing] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [inspection, setInspection] = useState<
    { workspace: string; info: WorkspaceInspection } | undefined
  >(undefined);
  const settingsBridge = window.agentControlDesktop?.settings;
  const images = prefill?.images ?? [];
  // The host's list of folders, for a phone; null while it loads.
  const [workspaceChoices, setWorkspaceChoices] = useState<RemoteSessionRoot[] | null>(null);
  const [workspaceChoicesError, setWorkspaceChoicesError] = useState("");
  const hostChoosesFolder = loadWorkspaceChoices !== undefined;

  useEffect(() => {
    if (!loadWorkspaceChoices) return;
    let current = true;
    loadWorkspaceChoices().then(
      (roots) => {
        if (!current) return;
        setWorkspaceChoices(roots);
        // what the dialog opened on stays when the host offers it; otherwise the first offered folder
        setWorkspace((chosen) =>
          roots.some((root) => root.root === chosen) ? chosen : (roots[0]?.root ?? ""),
        );
      },
      (error: unknown) => {
        if (!current) return;
        setWorkspaceChoices([]);
        setWorkspaceChoicesError(error instanceof Error ? error.message : String(error));
        setWorkspace("");
      },
    );
    return () => {
      current = false;
    };
  }, [loadWorkspaceChoices]);

  useEffect(() => {
    if (!workspace || !settingsBridge) return;
    let current = true;
    settingsBridge.inspectWorkspace(workspace).then(
      (info) => {
        if (current) setInspection({ workspace, info });
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [workspace, settingsBridge]);

  useEffect(() => {
    if (!canPick) return;
    let current = true;
    terminalBridge!.listAgents().then(
      (found) => {
        if (!current) return;
        setAgents(found);
        chooseAgent(initialAgent(found, choice), choice);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
    // the first answer decides the starting agent; later renders keep the user's pick
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canPick, terminalBridge]);

  /** Picks an agent, with the screen and permission mode it starts on. */
  function chooseAgent(next: AgentKindId, remembered?: NewSessionChoice): void {
    setAgentKind(next);
    const entry = agentCatalogEntry(next);
    setSurface(remembered?.agentKind === next && entry.surfaces.includes(remembered.surface) ? remembered.surface : entry.defaultSurface);
    setPermissionMode(agentDefaults[next]?.launch?.permissionMode ?? "");
  }

  // An answer for a folder the user has since left must not decide anything.
  const info = inspection?.workspace === workspace ? inspection.info : undefined;
  // a project that starts new sessions in a worktree by default opens the dialog on it
  const isolation = hostChoosesFolder
    ? "workspace"
    : (pickedIsolation ?? (info?.newSessionWorktreeRoot ? "worktree" : "workspace"));
  const broad = !terminal && info?.broad === true;
  const showIsolation =
    !hostChoosesFolder &&
    (info?.git === true || isolation === "worktree" || prefill?.mainCheckout === true);
  const agentEntry = agentCatalogEntry(agentKind);
  const modes = permissionModes(agentKind);

  function cancel(): void {
    // The images were issued to this window for the new session; a dismissed
    // dialog gives them back instead of leaving them to expire.
    const tokens = images.flatMap((image) => (image.token ? [image.token] : []));
    if (tokens.length > 0)
      void settingsBridge?.discardAttachments(tokens).catch(() => undefined);
    onCancel();
  }

  async function chooseWorkspace(): Promise<void> {
    if (!settingsBridge) return;
    setChoosing(true);
    setWorkspaceError("");
    try {
      const selected = await settingsBridge.chooseWorkspace(workspace);
      if (selected) setWorkspace(selected);
    } catch (error) {
      setWorkspaceError(
        t(error instanceof Error ? error.message : String(error)),
      );
    } finally {
      setChoosing(false);
    }
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    // Enter in the name field must not start the agent in a broad folder; that
    // takes the explicit "이 폴더에서 그대로 시작" button.
    if (broad) return;
    create();
  }

  function create(): void {
    if (!workspace) return;
    const trimmedTitle = title.trim();
    const branch = worktreeBranch.trim() || undefined;
    if (terminal) {
      if (submitting) return;
      setSubmitError("");
      setSubmitting(true);
      // the settings' defaults, with the permission mode this dialog chose ("" follows the agent's own)
      const { permissionMode: _default, ...defaults } = agentDefaults[agentKind]?.launch ?? {};
      const launch: AgentLaunchOptions = { ...defaults, ...(permissionMode ? { permissionMode } : {}) };
      void Promise.resolve(
        onCreate({
          title:
            !trimmedTitle || trimmedTitle === defaultTitle
              ? directoryName(workspace)
              : trimmedTitle,
          workspace,
          kind: "terminal",
          ...(agentKind !== "shell" ? { agentKind } : {}),
          surface,
          ...(Object.keys(launch).length > 0 ? { launch } : {}),
          ...(isolation === "worktree" ? { isolation, ...(branch ? { worktreeBranch: branch } : {}) } : {}),
          remember: true,
        }),
      )
        .catch((error: unknown) =>
          setSubmitError(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => setSubmitting(false));
      return;
    }
    const suggestedBranch =
      isolation === "worktree" && branch === prefill?.worktreeBranch;
    onCreate({
      title:
        !trimmedTitle || trimmedTitle === defaultTitle
          ? DEFAULT_SESSION_TITLE
          : trimmedTitle,
      workspace,
      isolation,
      worktreeBranch: branch,
      // The requirement and the fetch belong to the branch that was suggested; a
      // name the user typed instead may be a new branch.
      ...(prefill?.worktreeBranchExisting && suggestedBranch
        ? { worktreeBranchExisting: true }
        : {}),
      ...(prefill?.worktreePull && suggestedBranch
        ? { worktreePull: prefill.worktreePull }
        : {}),
      ...(prefill?.workLink ? { workLink: prefill.workLink } : {}),
      // A request handed over with the dialog, from quick input or a link, still
      // waits in the new session's composer.
      initialPrompt: prefill?.prompt?.trim() || undefined,
      initialImages: images.length > 0 ? images : undefined,
      // a handed-over request is GJC work, not a choice of what new sessions open
      ...(canPick && !prefill ? { remember: true } : {}),
    });
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={cancel}>
      <form
        className="new-session-dialog"
        aria-label={t("새 세션")}
        onSubmit={submit}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <span>
            <AgentMark agentKind={agentKind} size={28} />
          </span>
          <div>
            <h2>{t("새 세션")}</h2>
            <p>
              {gjcOnly
                ? t("넘겨받은 요청이라 GJC로 엽니다. 프롬프트, 스크린샷, 작업 복사본은 GJC만 받습니다.")
                : canPick
                  ? t("에이전트와 작업할 폴더를 고르세요.")
                  : t("여기서는 GJC 세션만 시작할 수 있습니다. 작업할 폴더를 고르세요.")}
            </p>
          </div>
          <button className="icon-button" type="button" onClick={cancel}>
            <X size={18} />
          </button>
        </header>
        {canPick && agents.length > 0 && (
          <fieldset className="agent-options">
            <legend>{t("에이전트")}</legend>
            {agents.map((agent) => (
              <label
                key={agent.id}
                className={agent.installed ? undefined : "agent-options__unavailable"}
                title={agent.installed ? (agent.binary ?? agent.name) : agent.reason}
              >
                <input
                  type="radio"
                  name="session-agent"
                  value={agent.id}
                  checked={agentKind === agent.id}
                  disabled={!agent.installed}
                  onChange={() => chooseAgent(agent.id)}
                />{" "}
                <AgentMark agentKind={agent.id} size={15} />
                {agent.id === "shell" ? t("셸") : agent.name}
                {agent.installed
                  ? agent.version
                    ? <small>{agent.version}</small>
                    : null
                  : <small>{agent.reason ?? t("사용할 수 없음")}</small>}
              </label>
            ))}
          </fieldset>
        )}
        {terminal && agentEntry.surfaces.length > 1 && (
          <div className="session-kind-switch" role="group" aria-label={t("처음 열 화면")}>
            {agentEntry.surfaces.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={surface === option}
                onClick={() => setSurface(option)}
              >
                {option === "chat" ? t("채팅") : t("터미널")}
              </button>
            ))}
          </div>
        )}
        <label>
          <span>{t("세션 이름")}</span>
          <input
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        {terminal && modes.length > 0 && (
          <div className="new-session-field">
            <span>{t("승인 방식")}</span>
            <Dropdown
              ariaLabel={t("승인 방식")}
              value={permissionMode}
              options={[
                // omp's chat asks before each tool unless told otherwise: its cards are how it asks (design §10)
                { value: "", label: agentEntry.chatRuntime && surface === "chat" ? t("매번 묻기 (기본)") : t("에이전트 기본값") },
                ...modes.map((mode) => ({ value: mode, label: mode })),
              ]}
              onChange={setPermissionMode}
            />
          </div>
        )}
        {showIsolation && (
          <fieldset className="isolation-options">
            <legend>{t("작업 방식")}</legend>
            <label>
              <input
                type="radio"
                checked={isolation === "workspace"}
                onChange={() => setIsolation("workspace")}
              />{" "}
              {t("지금 폴더에서 바로 작업")} </label>
            <label
              title={t("저장소를 새 폴더에 복사해 그곳에서만 작업합니다(git worktree). 지금 폴더의 파일은 바뀌지 않아 안전하게 시도할 수 있습니다.")}
            >
              <input
                type="radio"
                checked={isolation === "worktree"}
                onChange={() => setIsolation("worktree")}
              />{" "}
              {t("별도 복사본에서 작업")} </label>
            {isolation === "worktree" && (
              <input
                placeholder={t("브랜치 이름 (선택)")}
                value={worktreeBranch}
                onChange={(e) => setWorktreeBranch(e.target.value)}
              />
            )}
            {prefill?.mainCheckout &&
              isolation === "workspace" &&
              workspace === prefill.workspace && (
                <p className="isolation-options__note">
                  {t("이 폴더는 저장소의 기본 작업 폴더입니다. 커밋하지 않은 변경이 있으면 세션의 수정과 섞입니다. 따로 두려면 별도 복사본을 고르세요.")}
                </p>
              )}
          </fieldset>
        )}
        {hostChoosesFolder ? (
          <div className="new-session-field">
            <span>{t("폴더")}</span>
            {workspaceChoices === null ? (
              <p className="new-session-field__note">{t("호스트에서 프로젝트 폴더를 불러오는 중…")}</p>
            ) : workspaceChoices.length > 0 ? (
              <Dropdown
                ariaLabel={t("폴더")}
                value={workspace}
                options={workspaceChoices.map((root) => ({
                  value: root.root,
                  label: root.name,
                  description: root.root,
                }))}
                onChange={setWorkspace}
              />
            ) : (
              <p className="new-session-field__note" role="alert">
                {workspaceChoicesError || t("휴대폰에서 시작할 수 있는 프로젝트 폴더가 없습니다. 이 Mac에서 먼저 그 폴더의 세션을 열어 주세요.")}
              </p>
            )}
            <small className="new-session-field__note">
              {t("휴대폰에서는 이 Mac이 이미 쓰고 있는 프로젝트 폴더에서만 새 세션을 시작할 수 있습니다.")}
            </small>
          </div>
        ) : (
        <label>
          <span>{t("폴더")}</span>
          <div className="project-location-field">
            <FolderOpen size={17} />
            <code title={workspace}>
              {workspace || t("폴더를 고르세요")}
            </code>
            <button
              type="button"
              className="button-secondary"
              disabled={choosing}
              onClick={() => void chooseWorkspace()}
            >
              {choosing ? t("선택 중…") : t("선택…")}
            </button>
          </div>
        </label>
        )}
        {broad && (
          <p className="broad-workspace-warning" role="alert">
            {t("홈·문서·바탕화면처럼 넓은 폴더입니다. 에이전트가 이 폴더 안의 모든 파일을 읽고 바꿀 수 있습니다. 작업할 프로젝트 폴더를 따로 고르는 것을 권장합니다.")}
          </p>
        )}
        {workspaceError && <p role="alert">{workspaceError}</p>}
        {submitError && <p role="alert">{submitError}</p>}
        {images.length > 0 && (
          <div className="composer-images new-session-images">
            {images.map((image) => (
              <span key={image.id}>
                <img
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt={image.name}
                />
              </span>
            ))}
          </div>
        )}
        <footer>
          <button type="button" className="button-secondary" onClick={cancel}>
            {t("취소")} </button>
          {broad ? (
            <>
              <button
                type="button"
                className="button-secondary"
                onClick={create}
              >
                {t("이 폴더에서 그대로 시작")}
              </button>
              <button
                type="button"
                className="button-primary"
                disabled={choosing}
                onClick={() => void chooseWorkspace()}
              >
                <FolderOpen size={15} /> {t("폴더 선택…")}
              </button>
            </>
          ) : (
            <button
              type="submit"
              className="button-primary"
              disabled={!workspace || submitting}
            >
              <Plus size={15} /> {t("세션 시작")}{" "}
            </button>
          )}
        </footer>
      </form>
    </div>
  );
}

// A session title is the whole first request, which runs to hundreds of
// characters. The row is one line, so it is cut to something readable rather
// than left to overflow the dialog.
export function sessionSummaryLine(title: string, limit = 72): string {
  const value = title.replace(/\s+/gu, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}\u2026` : value;
}

// The full path is rarely the useful part; the project folder is.
export function workspaceLabelFor(workspace: string): string {
  const trimmed = workspace.replace(/\/+$/u, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  return parts.length <= 2 ? trimmed : `…/${parts.slice(-2).join("/")}`;
}

/**
 * Past sessions on disk, the way `gjc --resume` offers them in a terminal.
 *
 * The sidebar only lists sessions the broker still reports as live, so anything
 * older is unreachable from the window without this.
 */
const HISTORY_PAGE_SIZE = 100;

export function ResumeSessionDialog({
  sessions,
  loading,
  error,
  busyId,
  onClose,
  onOpen,
}: {
  sessions: HistorySession[];
  loading: boolean;
  error: string;
  busyId: string | null;
  onClose: () => void;
  onOpen: (sessionId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(HISTORY_PAGE_SIZE);
  const value = query.trim().toLowerCase();
  // An id prefix is how the CLI addresses a session, so it is matched too.
  const visible = value
    ? sessions.filter(
        (session) =>
          session.id.toLowerCase().startsWith(value) ||
          session.title.toLowerCase().includes(value) ||
          session.workspace.toLowerCase().includes(value),
      )
    : sessions;
  // The list is no longer capped, but rendering thousands of rows at once is not
  // free. Newest rows render first and the rest arrive a page at a time; search
  // still looks at every session, not only the rendered page.
  useEffect(() => {
    setShown(HISTORY_PAGE_SIZE);
  }, [sessions, value]);
  const rendered = visible.slice(0, shown);
  // A fork is named where it sits: the list is ordered by recency, so moving a fork
  // under a source that may be hundreds of rows down would hide it instead of
  // showing what it is. The source is named when the same window lists it.
  const titlesById = new Map(visible.map((session) => [session.id, sessionTitleText(session.title)]));
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="resume-session-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("지난 세션 이어서 진행")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <RotateCcw size={16} />
          <input
            autoFocus
            value={query}
            placeholder={t("세션 ID, 제목, 폴더로 찾기")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onClose();
            }}
          />
          <button className="icon-button" type="button" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="resume-session-list">
          {loading && (
            <div className="global-search-empty">
              <span className="mini-spinner" />
              <small>{t("세션 기록을 읽는 중…")}</small>
            </div>
          )}
          {error && <p className="diff-error">{error}</p>}
          {!loading && !error && visible.length === 0 && (
            <div className="global-search-empty">
              <strong>{t("이어서 진행할 세션이 없습니다")}</strong>
            </div>
          )}
          {rendered.map((session) => (
            <button
              type="button"
              key={session.id}
              disabled={busyId !== null}
              onClick={() => onOpen(session.id)}
            >
              <span className="resume-session-head">
                <strong>{sessionSummaryLine(sessionTitleText(session.title))}</strong>
                {session.live && <em className="resume-live">{t("진행 중")}</em>}
                {session.parentId && (
                  <em
                    className="resume-fork"
                    title={
                      titlesById.get(session.parentId)
                        ? t`${titlesById.get(session.parentId)}에서 포크`
                        : t`포크: ${session.parentId}`
                    }
                  >
                    {t("포크")} </em>
                )}
              </span>
              <small>
                {workspaceLabelFor(session.workspace) || t("폴더 정보 없음")}
              </small>
              <span className="resume-session-meta">
                {/* 8 chars collide across real sessions; 12 is unambiguous. */}
                <code>{session.id.slice(0, 12)}</code>
                <time>{session.updatedAt}</time>
                <small>{session.messageCount}{t("개 대화")}</small>
                {busyId === session.id && <span className="mini-spinner" />}
              </span>
            </button>
          ))}
          {visible.length > rendered.length && (
            <button
              type="button"
              className="resume-session-more"
              onClick={() => setShown((current) => current + HISTORY_PAGE_SIZE)}
            >
              {t("더 보기 (")}{visible.length - rendered.length})
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

/** What a search row opens: the session, and the message in it when the row names one. */
export interface SearchTarget {
  sessionId: string;
  itemId?: string;
}

type SearchOption =
  | { kind: "action"; action: SearchAction }
  | { kind: "session"; target: SearchTarget };

/** Where in a session a search matched, as the row says it. */
function searchFieldLabel(field: SessionSearchField): string {
  if (field === "title") return t("제목");
  return field === "firstMessage" ? t("첫 메시지") : t("마지막 메시지");
}

function MatchedText({ preview }: { preview: MatchPreview }) {
  return (
    <>
      {preview.before}
      <mark>{preview.match}</mark>
      {preview.after}
    </>
  );
}

/** What a session row opens: its message when it names one, otherwise just the session. */
function sessionHitTarget(hit: SessionSearchHit): SearchTarget {
  return { sessionId: hit.sessionId, ...(hit.itemId === undefined ? {} : { itemId: hit.itemId }) };
}

/** Said once per change, never per row: how many rows the words found, or why there are none. */
function resultsStatus({
  query,
  loading,
  error,
  settled,
  count,
}: {
  query: string;
  loading: boolean;
  error: string;
  settled: boolean;
  count: number;
}): string {
  if (!query.trim()) return "";
  if (loading) return t("대화 인덱스를 검색하는 중…");
  if (error) return error;
  if (!settled) return "";
  if (count === 0) return t("검색 결과가 없습니다");
  return count === 1 ? t("결과 1개") : t`결과 ${count}개`;
}

export function GlobalSearchDialog({
  query,
  onQueryChange,
  onClose,
  onPick,
  actions = [],
  onPickAction,
  search,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  onClose: () => void;
  onPick: (target: SearchTarget) => void;
  /** Things this window can do, matched alongside the transcript search. */
  actions?: readonly SearchAction[];
  onPickAction?: (action: SearchAction) => void;
  /**
   * The search a phone runs through the host (design M6), which answers only with sessions the
   * phone can see; absent, the desktop searches its own index.
   */
  search?: Pick<ProductivityDesktopBridge, "searchTranscripts" | "searchSessions">;
}) {
  const [results, setResults] = useState<GlobalSearchResult[]>([]);
  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [resolvedQuery, setResolvedQuery] = useState("");
  // The highlighted row belongs to the words it was chosen under: other words show other rows,
  // so it falls back to the first one without an effect having to reset it.
  const [cursor, setCursor] = useState({ query, index: 0 });
  const listId = useId();
  const resultsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // A word an input method has not committed yet. Its text is already in the box, but the input
  // method still holds it: emptying the box now would bring its last syllable back with the next key.
  const composingRef = useRef(false);

  useEffect(() => {
    const bridge = search ?? window.agentControlDesktop?.productivity;
    const value = query.trim();
    if (!bridge || !value) {
      queueMicrotask(() => {
        setLoading(false);
        setResults([]);
        setSessionHits([]);
        setResolvedQuery("");
      });
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      // Sessions are asked for only from two characters on; a shorter query would match nearly all.
      void Promise.all([
        bridge.searchTranscripts(value, 40),
        sessionSearchTerms(value).length > 0 ? bridge.searchSessions(value, 20) : Promise.resolve([]),
      ])
        .then(([hits, sessions]) => {
          if (active) {
            setResults(hits);
            setSessionHits(sessions);
            setResolvedQuery(value);
          }
        })
        .catch((reason) => {
          if (active)
            setError(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, search]);

  const settled = !loading && resolvedQuery === query.trim();
  // The first or last message that matched is already a session row; it is not listed twice.
  const messageRows = withoutSessionHits(results, sessionHits);
  const showHeadings = sessionHits.length > 0 && messageRows.length > 0;
  // What Enter opens for each row the keys can reach: actions, session rows, then transcript
  // rows, as drawn. Rows are drawn only once the answer is for these words, so a highlight never
  // moves over rows that are about to be replaced.
  const actionRows = filterSearchActions(actions, query);
  const sessionTargets: SearchTarget[] = settled
    ? [...sessionHits.map(sessionHitTarget), ...messageRows]
    : [];
  const options: SearchOption[] = [
    ...actionRows.map((action): SearchOption => ({ kind: "action", action })),
    ...sessionTargets.map((target): SearchOption => ({ kind: "session", target })),
  ];
  const active = cursor.query === query ? Math.max(0, Math.min(cursor.index, options.length - 1)) : 0;
  const pick = (option: SearchOption | undefined): void => {
    if (!option) return;
    if (option.kind === "action") onPickAction?.(option.action);
    else onPick(option.target);
  };
  const optionId = (index: number) => `${listId}-option-${index}`;
  const optionProps = (index: number) => ({
    id: optionId(index),
    role: "option" as const,
    "aria-selected": index === active,
    // Focus stays in the box; the box names the highlighted row (aria-activedescendant).
    tabIndex: -1,
    // Moving, not entering: a row that scrolls under a resting pointer must not take the highlight.
    onMouseMove: () => {
      if (index !== active) setCursor({ query, index });
    },
  });
  const moveTo = (index: number) => {
    setCursor({ query, index });
    // The first row shows its heading too; any other only has to come into view.
    if (index === 0 && resultsRef.current) resultsRef.current.scrollTop = 0;
    else document.getElementById(optionId(index))?.scrollIntoView?.({ block: "nearest" });
  };
  const searchLabel = actions.length > 0
    ? t("메시지, 파일, 도구 실행 검색 또는 명령")
    : t("메시지, 파일, 도구 실행 검색");
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // An input method's Enter picks a character, and its arrows pick a candidate: not the list's.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      // One layer at a time, as a search field takes it everywhere: the words go first, the
      // dialog on the next press.
      if (query !== "") {
        event.preventDefault();
        event.stopPropagation();
        onQueryChange("");
      } else {
        onClose();
      }
      return;
    }
    // Shift+Home selects the box's text, Cmd+Down moves its caret: those stay the box's.
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const count = options.length;
    if (count === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveTo((active + 1) % count);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveTo((active - 1 + count) % count);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTo(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTo(count - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      pick(options[active]);
    }
  };

  return (
    <div
      className="modal-backdrop global-search-backdrop"
      role="presentation"
      onMouseDown={onClose}
    >
      <section
        className="global-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("전체 대화 검색")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <Search size={18} />
          <input
            ref={inputRef}
            autoFocus
            role="combobox"
            aria-label={searchLabel}
            aria-autocomplete="list"
            aria-expanded={options.length > 0}
            aria-controls={`${listId}-list`}
            aria-activedescendant={options.length > 0 ? optionId(active) : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={searchLabel}
            onChange={(event) => onQueryChange(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            // Leaving the box commits or drops the word either way.
            onBlur={() => {
              composingRef.current = false;
            }}
            onKeyDown={onKeyDown}
          />
          {query !== "" && (
            <button
              type="button"
              className="global-search-clear"
              aria-label={t("검색어 지우기")}
              // Focus stays in the box, so the next key still types or moves the highlight.
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                // The × keeps focus in the box (mousedown is held back), so a word being composed
                // would stay open under the cleared box; it is committed or cancelled first.
                if (composingRef.current) return;
                onQueryChange("");
                inputRef.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          )}
          <kbd>ESC</kbd>
        </header>
        <p className="global-search-status" role="status" aria-live="polite">
          {resultsStatus({ query, loading, error, settled, count: options.length })}
        </p>
        <div
          className="global-search-results"
          id={`${listId}-list`}
          ref={resultsRef}
          {...(options.length > 0 ? { role: "listbox", "aria-label": t("검색 결과") } : {})}
        >
          {!query.trim() && actionRows.length === 0 && (
            <div className="global-search-empty">
              <FileSearch size={24} />
              <strong>{t("모든 Peacock 대화를 검색합니다")}</strong>
              <small>
                {t("메시지, 계획, 도구 출력과 첨부 파일 내용을 찾을 수 있습니다.")} </small>
            </div>
          )}
          {loading && (
            <div className="global-search-empty">
              <span className="mini-spinner" />
              <small>{t("대화 인덱스를 검색하는 중…")}</small>
            </div>
          )}
          {error && <p className="diff-error">{error}</p>}
          {settled &&
            query.trim() &&
            !error &&
            results.length === 0 &&
            sessionHits.length === 0 &&
            actionRows.length === 0 && (
              <div className="global-search-empty">
                <strong>{t("검색 결과가 없습니다")}</strong>
              </div>
            )}
          {actionRows.length > 0 && (
            <h3 className="global-search-heading" role="presentation">
              {t("빠른 실행")}
            </h3>
          )}
          {actionRows.map((action, index) => (
            <button
              type="button"
              key={action.id}
              {...optionProps(index)}
              onClick={() => pick({ kind: "action", action })}
            >
              <span>
                <strong>{action.title}</strong>
                {action.subtitle && <small>{action.subtitle}</small>}
              </span>
              <p />
              <code>{action.shortcut ?? t("동작")}</code>
            </button>
          ))}
          {settled && showHeadings && (
            <h3 className="global-search-heading" role="presentation">
              {t("세션 결과")}
            </h3>
          )}
          {settled &&
            sessionHits.map((hit, index) => (
              <button
                type="button"
              key={`session-${hit.sessionId}-${hit.field}`}
              {...optionProps(actionRows.length + index)}
              onClick={() => onPick(sessionHitTarget(hit))}
              >
                <span>
                  <strong>{hit.sessionTitle}</strong>
                  <small>{hit.workspace}</small>
                </span>
                <p>
                  <MatchedText preview={hit.preview} />
                </p>
                <code>{searchFieldLabel(hit.field)}</code>
              </button>
            ))}
          {settled && showHeadings && (
            <h3 className="global-search-heading" role="presentation">
              {t("대화 내용")}
            </h3>
          )}
          {settled &&
            messageRows.map((result, index) => (
              <button
                type="button"
                key={`${result.sessionId}-${result.itemId}`}
                {...optionProps(actionRows.length + sessionHits.length + index)}
                onClick={() => onPick(result)}
              >
                <span>
                  <strong>{result.sessionTitle}</strong>
                  <small>{result.workspace}</small>
                </span>
                <p>{result.snippet || result.displayText}</p>
                <code>{result.kind}</code>
              </button>
            ))}
        </div>
      </section>
    </div>
  );
}
