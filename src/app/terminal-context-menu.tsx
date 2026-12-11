import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";

export interface TerminalContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

export interface TerminalContextMenuProps {
  menu: TerminalContextMenuState;
  isSplit?: boolean;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onFind: () => void;
  onClear: () => void;
  onSplitHorizontal?: () => void;
  onSplitVertical?: () => void;
  onCloseSplit?: () => void;
  onClose: () => void;
}

export function TerminalContextMenu({
  menu,
  isSplit = false,
  onCopy,
  onPaste,
  onSelectAll,
  onFind,
  onClear,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
  onClose,
}: TerminalContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) {
      setPosition({ left: menu.x, top: menu.y });
      return;
    }
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    setPosition({
      left: Math.min(menu.x, maxLeft),
      top: Math.min(menu.y, maxTop),
    });
  }, [menu.x, menu.y]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    const onBlur = (): void => onClose();
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose]);

  const run = (action: () => void): void => {
    onClose();
    action();
  };

  const hasSplitActions = Boolean(onSplitHorizontal || onSplitVertical || (isSplit && onCloseSplit));

  return (
    <div
      ref={menuRef}
      className="terminal-context-menu"
      role="menu"
      aria-label={t("터미널 메뉴")}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="terminal-context-menu__item"
        disabled={!menu.hasSelection}
        onClick={() => run(onCopy)}
      >
        <span>{t("복사")}</span>
        <kbd>⌘C</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        className="terminal-context-menu__item"
        onClick={() => run(onPaste)}
      >
        <span>{t("붙여넣기")}</span>
        <kbd>⌘V</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        className="terminal-context-menu__item"
        onClick={() => run(onSelectAll)}
      >
        <span>{t("모두 선택")}</span>
        <kbd>⌘A</kbd>
      </button>
      <div className="terminal-context-menu__sep" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="terminal-context-menu__item"
        onClick={() => run(onFind)}
      >
        <span>{t("검색…")}</span>
        <kbd>⌘F</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        className="terminal-context-menu__item"
        onClick={() => run(onClear)}
      >
        <span>{t("화면 지우기")}</span>
        <kbd>⌘K</kbd>
      </button>
      {hasSplitActions && (
        <>
          <div className="terminal-context-menu__sep" role="separator" />
          {onSplitHorizontal && (
            <button
              type="button"
              role="menuitem"
              className="terminal-context-menu__item"
              onClick={() => run(onSplitHorizontal)}
            >
              <span>{t("좌우 터미널 분할")}</span>
            </button>
          )}
          {onSplitVertical && (
            <button
              type="button"
              role="menuitem"
              className="terminal-context-menu__item"
              onClick={() => run(onSplitVertical)}
            >
              <span>{t("상하 터미널 분할")}</span>
            </button>
          )}
          {isSplit && onCloseSplit && (
            <button
              type="button"
              role="menuitem"
              className="terminal-context-menu__item"
              onClick={() => run(onCloseSplit)}
            >
              <span>{t("분할 닫기")}</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}
