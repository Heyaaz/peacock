import { useEffect, useState } from "react";
import { Undo2, CornerDownRight, GitFork, ListTree, PencilLine, X } from "lucide-react";
import type { SessionTreeEntry } from "../../shared/agent-contract";
import { t } from "../i18n";

const ROLE_LABEL: Record<SessionTreeEntry["role"], string> = {
  user: "나",
  assistant: "응답",
  tool: "도구",
  compaction: "압축 요약",
  branch_summary: "갈래 요약",
};

type Loaded = { state: "loading" } | { state: "ready"; entries: SessionTreeEntry[] } | { state: "failed"; error: string };

/** Past this many entries the tree opens on its turns; the rest is one click away. */
const LONG_TREE = 80;

/** A row the summary view keeps: a message of yours, a divider, a retry label, or where the chat is. */
function summaryRow(entry: SessionTreeEntry): boolean {
  return (
    entry.role === "user" ||
    entry.role === "compaction" ||
    entry.role === "branch_summary" ||
    entry.current ||
    entry.label !== undefined
  );
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

/**
 * "대화 트리": the conversation's entries as omp keeps them, branches indented under the point
 * they left, the current branch marked. Any entry: move the conversation there, in the same file
 * (the chat then shows that branch only). A message of yours: rewrite it (the conversation moves to
 * before it, its text in the composer), or fork a new chat that ends there.
 */
export function SessionTreeDialog({
  load,
  onFork,
  onNavigate,
  onNavigateLeaf,
  onClose,
}: {
  load: () => Promise<SessionTreeEntry[]>;
  onFork?: (entry: SessionTreeEntry) => Promise<unknown>;
  /** Moves the conversation to the entry; a user message's text goes to the composer. */
  onNavigate?: (entry: SessionTreeEntry) => Promise<unknown>;
  /** Moves to omp's exact leaf when the tree can only show the position as an approximate row. */
  onNavigateLeaf?: (leafId: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** Leaves this dialog moved away from, newest last: the way back to where the chat was. */
  const [trail, setTrail] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    load().then(
      (entries) => current && setLoaded({ state: "ready", entries }),
      (failure: unknown) => current && setLoaded({ state: "failed", error: errorText(failure) }),
    );
    return () => {
      current = false;
    };
  }, [load]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const act = async (entry: SessionTreeEntry, work: (entry: SessionTreeEntry) => Promise<unknown>) => {
    setBusy(entry.id);
    setError("");
    try {
      await work(entry);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(null);
    }
  };
  const allEntries = loaded.state === "ready" ? loaded.entries : [];
  const current = allEntries.find((entry) => entry.current);
  /** omp's leaf, including the bookkeeping or notice entry the tree cannot show as a row. */
  const currentLeaf = current ? (onNavigateLeaf ? (current.leafId ?? current.id) : current.id) : undefined;
  /**
   * Moves the chat and reloads the tree in place, so another branch is one more click
   * rather than a closed dialog. The leaf left behind goes on the trail for `goBack`.
   */
  const navigate = async (busyId: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(busyId);
    setError("");
    try {
      await work();
      setLoaded({ state: "ready", entries: await load() });
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const moveTo = async (entry: SessionTreeEntry, remember: boolean): Promise<boolean> => {
    if (!onNavigate) return false;
    const left = currentLeaf;
    const moved = await navigate(entry.id, () => onNavigate(entry));
    if (moved && remember && left && left !== entry.id) setTrail((trail) => [...trail, left]);
    return moved;
  };
  const goBack = async () => {
    const target = trail.at(-1);
    if (!target) return;
    if (onNavigateLeaf) {
      if (await navigate(target, () => onNavigateLeaf(target))) setTrail((trail) => trail.slice(0, -1));
      return;
    }
    const entry = allEntries.find((item) => item.id === target);
    if (!entry) {
      setTrail((trail) => trail.slice(0, -1));
      return;
    }
    if (await moveTo(entry, false)) setTrail((trail) => trail.slice(0, -1));
  };
  const summarized = allEntries.length > LONG_TREE && !showAll;
  const shown = summarized ? allEntries.filter(summaryRow) : allEntries;
  const hidden = allEntries.length - shown.length;
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="session-tree-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("대화 트리")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <ListTree size={15} aria-hidden="true" />
          <strong>{t("대화 트리")}</strong>
          {allEntries.length > LONG_TREE && (
            <button
              type="button"
              className={`session-tree-filter${showAll ? " is-on" : ""}`}
              aria-pressed={showAll}
              onClick={() => setShowAll((open) => !open)}
            >
              {showAll ? t("요약만") : t("모두 보기")}
            </button>
          )}
          {trail.length > 0 && (
            <button type="button" className="session-tree-back" disabled={busy !== null} onClick={() => void goBack()}>
              <Undo2 size={12} aria-hidden="true" /> {t("이전 위치로")}
            </button>
          )}
          <button type="button" className="icon-button" aria-label={t("닫기")} onClick={onClose}>
            <X size={14} />
          </button>
        </header>
        <div className="session-tree-body">
          {loaded.state === "loading" && (
            <div className="context-dialog-status">
              <span className="mini-spinner" />
              <small>{t("omp에 대화 트리를 묻는 중…")}</small>
            </div>
          )}
          {loaded.state === "failed" && <p className="diff-error">{loaded.error}</p>}
          {loaded.state === "ready" && allEntries.length === 0 && (
            <p className="context-dialog-status">{t("아직 대화가 없습니다")}</p>
          )}
          {loaded.state === "ready" && shown.length > 0 && (
            <ol className="session-tree-list">
              {shown.map((entry) => (
                <li
                  key={entry.id}
                  className={`session-tree-entry session-tree-entry--${entry.role}${entry.onPath ? " is-on-path" : ""}${entry.current ? " is-current" : ""}`}
                  style={{ paddingLeft: `${10 + entry.depth * 16}px` }}
                >
                  <span className="session-tree-role">{t(ROLE_LABEL[entry.role])}</span>
                  <span className="session-tree-text" title={entry.text}>
                    {entry.label && <em>{entry.label}</em>}
                    {entry.text || "…"}
                  </span>
                  {entry.current && <span className="session-tree-here">{t("지금 여기")}</span>}
                  {(onFork || onNavigate) && (entry.role === "user" || !entry.current) && (
                    <span className="session-tree-actions">
                      {onNavigate && entry.role === "user" && entry.rewritable && (
                        <button type="button" disabled={busy !== null} title={t("이 메시지 전으로 대화를 옮기고 내용을 입력창에 넣습니다")} onClick={() => void moveTo(entry, true)}>
                          <PencilLine size={12} aria-hidden="true" /> {t("여기서 다시 쓰기")}
                        </button>
                      )}
                      {onNavigate && entry.role !== "user" && !entry.current && (
                        <button type="button" disabled={busy !== null} title={t("대화를 이 지점으로 옮깁니다 (같은 세션 파일 안에서)")} onClick={() => void moveTo(entry, true)}>
                          <CornerDownRight size={12} aria-hidden="true" /> {t("여기로 이동")}
                        </button>
                      )}
                      {onFork && entry.role === "user" && (
                        <button type="button" disabled={busy !== null} title={t("이 메시지까지를 새 채팅으로 복사합니다")} onClick={() => void act(entry, onFork)}>
                          <GitFork size={12} aria-hidden="true" /> {t("여기까지 포크")}
                        </button>
                      )}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          )}
          {summarized && hidden > 0 && (
            <p className="context-dialog-status">{t`응답·도구 ${hidden}개를 요약에서 뺐습니다`}</p>
          )}
          {error && <p className="diff-error">{error}</p>}
        </div>
      </section>
    </div>
  );
}
