import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { formatShortcut, shortcutGroups } from "../../shared/shortcuts";
import { t } from "../i18n";

/**
 * Every shortcut the registry declares, by group. The shortcut dialog (⌘/) and Settings › 일반
 * both show this, so the two cannot disagree with each other or with the handlers.
 */
export function ShortcutTable({ card = false }: { card?: boolean }) {
  return (
    <table className={`shortcut-table${card ? " shortcut-table--card" : ""}`}>
      {shortcutGroups().map((group) => (
        <tbody key={group.id}>
          <tr>
            <th scope="rowgroup" colSpan={2}>
              {t(group.label)}
            </th>
          </tr>
          {group.shortcuts.map((definition) => (
            <tr key={definition.id}>
              <th scope="row">{t(definition.label)}</th>
              <td>
                <kbd>{formatShortcut(definition)}</kbd>
              </td>
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  );
}

/** ⌘/: the list of shortcuts, from anywhere in the window. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  // Read while rendering: the close button's autoFocus runs before this effect does.
  const [opener] = useState(() =>
    typeof document === "undefined" ? null : document.activeElement,
  );
  useEffect(
    () => () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    },
    [opener],
  );
  useEffect(() => {
    // In the capture phase so a dialog underneath (Settings closes itself on Escape) does not
    // see the key: Escape closes this list and nothing else.
    function closeWithEscape(event: globalThis.KeyboardEvent): void {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    window.addEventListener("keydown", closeWithEscape, true);
    return () => window.removeEventListener("keydown", closeWithEscape, true);
  }, [onClose]);
  return (
    <div className="modal-backdrop shortcuts-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("키보드 단축키")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <strong>{t("키보드 단축키")}</strong>
          <button
            type="button"
            className="icon-button"
            aria-label={t("닫기")}
            autoFocus
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>
        <div className="shortcuts-dialog__body">
          <ShortcutTable />
        </div>
      </section>
    </div>
  );
}
