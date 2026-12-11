import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowLeftRight,
  FolderGit2,
  FolderOpen,
  Globe,
  Info,
  LayoutGrid,
  ListTree,
  MessageCircleQuestion,
  PanelRight,
  Users,
  X,
} from "lucide-react";
import { formatShortcut, shortcut } from "../../shared/shortcuts";
import { t, useLanguage } from "../i18n";

/** What the list can offer, in the order it is shown. */
export type PanelLauncherItemId =
  | "browser"
  | "files"
  | "diff"
  | "inspector"
  | "subagents"
  | "side"
  | "tree"
  | "handoff";

/**
 * Each entry is offered only where its callback is given: the shell passes the ones this session
 * can use, under the conditions the header's own buttons used to have.
 */
export interface PanelLauncherProps {
  onOpenBrowser?: () => void;
  onOpenFiles?: () => void;
  onOpenDiff?: () => void;
  onOpenInspector?: () => void;
  onOpenSubagents?: () => void;
  onOpenSideChat?: () => void;
  /** Opens a dialog, not a panel. */
  onOpenTree?: () => void;
  /** Opens a dialog, not a panel. */
  onHandoff?: () => void;
  /** Closes the list (Escape, the close button). */
  onClose: () => void;
}

interface LauncherEntry {
  id: PanelLauncherItemId;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  /** The shortcut that does the same, printed at the end of the row. */
  hint?: string;
}

/**
 * The entries a set of callbacks stands for, in display order. The shell calls it too, to know
 * whether there is anything to list (a session with nothing to open has no panel button).
 */
export function panelLauncherItems(props: Omit<PanelLauncherProps, "onClose">): PanelLauncherItemId[] {
  const offered: [PanelLauncherItemId, (() => void) | undefined][] = [
    ["browser", props.onOpenBrowser],
    ["files", props.onOpenFiles],
    ["diff", props.onOpenDiff],
    ["inspector", props.onOpenInspector],
    ["subagents", props.onOpenSubagents],
    ["side", props.onOpenSideChat],
    ["tree", props.onOpenTree],
    ["handoff", props.onHandoff],
  ];
  return offered.flatMap(([id, callback]) => (callback ? [id] : []));
}

/** The attributes the header's buttons carried that other code and the smoke scripts look for. */
const MARKERS: Partial<Record<PanelLauncherItemId, Record<string, string>>> = {
  inspector: { "data-session-info": "" },
  handoff: { "data-handoff": "" },
};

/**
 * The list of panels, in the side slot while none is open: wide buttons, an icon and a name each, in
 * the way OpenBot lists what its empty right panel can open. Choosing a panel opens it in this
 * place; the conversation tree and the hand-off open their dialogs.
 *
 * Tab and the arrow keys (Home, End) move through the entries; Escape closes the list and gives the
 * focus back to what had it. Escape is only taken while the focus is inside, and is marked as taken
 * so that the shell does not read it as "stop the run".
 */
export function PanelLauncher(props: PanelLauncherProps) {
  useLanguage();
  const { onClose } = props;
  const listRef = useRef<HTMLUListElement>(null);
  const openerRef = useRef<Element | null>(null);

  // The focus goes to the first entry, and comes back to the button that opened the list.
  useEffect(() => {
    openerRef.current = document.activeElement;
    listRef.current?.querySelector<HTMLButtonElement>("button[data-launcher-item]")?.focus();
  }, []);

  const entries: LauncherEntry[] = [];
  const add = (id: PanelLauncherItemId, label: string, icon: ReactNode, onSelect: (() => void) | undefined, hint?: string) => {
    if (onSelect) entries.push({ id, label, icon, onSelect, ...(hint ? { hint } : {}) });
  };
  add("browser", t("브라우저 열기"), <Globe size={18} aria-hidden="true" />, props.onOpenBrowser);
  add("files", t("파일 열기"), <FolderOpen size={18} aria-hidden="true" />, props.onOpenFiles);
  add("diff", t("변경 파일 보기"), <FolderGit2 size={18} aria-hidden="true" />, props.onOpenDiff);
  add("inspector", t("세션 정보"), <Info size={18} aria-hidden="true" />, props.onOpenInspector);
  add("subagents", t("서브에이전트"), <Users size={18} aria-hidden="true" />, props.onOpenSubagents);
  add(
    "side",
    t("사이드 채팅"),
    <MessageCircleQuestion size={18} aria-hidden="true" />,
    props.onOpenSideChat,
    formatShortcut(shortcut("sideChat")),
  );
  add("tree", t("대화 트리 열기"), <ListTree size={18} aria-hidden="true" />, props.onOpenTree);
  add("handoff", t("다른 에이전트로 이어가기"), <ArrowLeftRight size={18} aria-hidden="true" />, props.onHandoff);

  function close(): void {
    const opener = openerRef.current;
    onClose();
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-launcher-item]") ?? []);
    if (buttons.length === 0) return;
    event.preventDefault();
    const at = buttons.findIndex((button) => button === document.activeElement);
    const last = buttons.length - 1;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? last
          : event.key === "ArrowDown"
            ? at < 0 || at === last
              ? 0
              : at + 1
            : at <= 0
              ? last
              : at - 1;
    buttons[next]?.focus();
  }

  return (
    <aside className="panel-launcher" aria-label={t("패널 목록")} onKeyDown={onKeyDown}>
      <header>
        <strong>{t("패널")}</strong>
        <button className="icon-button" type="button" title={t("닫기")} aria-label={t("닫기")} onClick={close}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>
      <div className="panel-launcher__body">
        <ul className="panel-launcher__list" ref={listRef}>
          {entries.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className="panel-launcher__item"
                data-launcher-item={entry.id}
                {...MARKERS[entry.id]}
                onClick={entry.onSelect}
              >
                <span className="panel-launcher__icon">{entry.icon}</span>
                <span className="panel-launcher__label">{entry.label}</span>
                {entry.hint && <kbd className="panel-launcher__hint">{entry.hint}</kbd>}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

/**
 * The one button a header holds for every panel: it opens the list, or closes the panels (and the
 * list) that are open, and reads as pressed meanwhile. The chat's header and a terminal session's
 * both draw it, so the two cannot drift apart; the shell decides what pressing it does.
 */
export function PanelToggleButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button
      className={`icon-button ${open ? "is-active" : ""}`}
      type="button"
      data-panel-toggle
      title={t("패널 열기·닫기")}
      aria-label={t("패널 열기·닫기")}
      aria-pressed={open}
      onClick={onClick}
    >
      <PanelRight size={18} />
    </button>
  );
}

/**
 * The small button in an open panel's header that goes back to the list of panels: the panel
 * is replaced by the list, so another can be chosen.
 */
export function PanelListButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      className="panel-list-button"
      type="button"
      title={t("패널 목록")}
      aria-label={t("패널 목록")}
      onClick={onClick}
    >
      <LayoutGrid size={15} aria-hidden="true" />
    </button>
  );
}
