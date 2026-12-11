import { X } from "lucide-react";
import { Fragment, useEffect, useId, useState } from "react";
import {
  comboKeys,
  formatShortcut,
  listedCombos,
  shortcutGroups,
  type ShortcutDefinition,
} from "../../shared/shortcuts";
import { t } from "../i18n";

/**
 * A shortcut's keys, each its own cap: ⇧⌘B is three. A range prints its first and last chord
 * (⌘1 – ⌘9); the line `formatShortcut` makes is the label a screen reader hears instead of
 * the glyphs one by one.
 */
export function ShortcutKeys({ definition }: { definition: ShortcutDefinition }) {
  const combos = listedCombos(definition);
  return (
    <span className="shortcut-keys" role="img" aria-label={formatShortcut(definition)}>
      {combos.map((combo, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <span className="shortcut-keys__between" aria-hidden="true">
              {definition.range ? "–" : t("또는")}
            </span>
          )}
          <span className="shortcut-keys__chord" aria-hidden="true">
            {comboKeys(combo).map((key, keyIndex) => (
              <kbd key={keyIndex}>{key}</kbd>
            ))}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/**
 * Every shortcut the registry declares, by group. The shortcut dialog (⌘/) and Settings › 일반
 * both show this, so the two cannot disagree with each other or with the handlers. In Settings
 * (`card`) each group is a card of its own, two side by side where the page is wide.
 */
export function ShortcutTable({ card = false }: { card?: boolean }) {
  const idBase = useId();
  return (
    <div className={`shortcut-list${card ? " shortcut-list--cards" : ""}`}>
      {shortcutGroups().map((group) => (
        <section key={group.id} className="shortcut-group" aria-labelledby={`${idBase}-${group.id}`}>
          <h4 id={`${idBase}-${group.id}`}>{t(group.label)}</h4>
          <dl>
            {group.shortcuts.map((definition) => (
              <div className="shortcut-row" key={definition.id}>
                <dt>{t(definition.label)}</dt>
                <dd>
                  <ShortcutKeys definition={definition} />
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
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
