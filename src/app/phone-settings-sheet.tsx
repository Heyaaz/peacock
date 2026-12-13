import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ToolViewMode } from "../../shared/agent-contract";
import { setLanguageMode, t, useLanguageMode, type LanguageMode } from "../i18n";
import { readStoredTheme, setThemeMode, type ThemeMode } from "../theme";
import { PhonePushSetting } from "./phone-push-toggle";
import "./phone-sheets.css";

interface ChoiceOption<T extends string> {
  value: T;
  label: string;
}

/**
 * One setting as a row of buttons: a phone has room for three of them and a finger hits a button
 * more surely than a dropdown's list.
 */
function PhoneChoice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ChoiceOption<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="phone-settings-row">
      <span className="phone-settings-row__label">{label}</span>
      <div className="phone-settings-choice" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === value}
            className={option.value === value ? "is-selected" : ""}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export interface PhoneSettingsSheetProps {
  toolViewMode: ToolViewMode;
  onToolViewModeChange: (mode: ToolViewMode) => void;
  onClose: () => void;
}

/**
 * The phone's own settings (design M7): theme, language and conversation density, all kept in
 * this browser. Nothing here calls the host: the host's settings window stays on the Mac, where
 * the runtime and folders it changes live.
 */
export function PhoneSettingsSheet({
  toolViewMode,
  onToolViewModeChange,
  onClose,
}: PhoneSettingsSheetProps) {
  const languageMode = useLanguageMode();
  // theme.ts keeps no subscribable state; the sheet reads the stored choice once and follows its own clicks.
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => readStoredTheme());

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      // The sheet is a modal: Escape closes it and goes no further, so the run behind it keeps going.
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop phone-settings-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="phone-settings-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("이 기기 설정")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <h2>{t("이 기기 설정")}</h2>
            <p>{t("이 휴대폰에만 저장됩니다. Mac의 설정은 바뀌지 않습니다.")}</p>
          </div>
          <button className="icon-button" type="button" aria-label={t("닫기")} onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <PhoneChoice<ThemeMode>
          label={t("테마")}
          value={themeMode}
          options={[
            { value: "light", label: t("라이트") },
            { value: "dark", label: t("다크") },
            { value: "system", label: t("시스템") },
            { value: "frost", label: "Frost" },
            { value: "midnight", label: "Midnight" },
          ]}
          onChange={(mode) => {
            setThemeMode(mode);
            setThemeModeState(mode);
          }}
        />
        <PhoneChoice<LanguageMode>
          label={t("언어")}
          value={languageMode}
          options={[
            { value: "ko", label: "한국어" },
            { value: "en", label: "English" },
            { value: "system", label: t("시스템") },
          ]}
          onChange={(mode) => {
            setLanguageMode(mode);
          }}
        />
        <PhoneChoice<ToolViewMode>
          label={t("대화 표시 방식")}
          value={toolViewMode}
          options={[
            { value: "reader", label: t("리더") },
            { value: "basic", label: t("요약") },
            { value: "reasoning", label: t("기본") },
            { value: "detailed", label: t("상세") },
          ]}
          onChange={onToolViewModeChange}
        />
        <PhonePushSetting />
      </section>
    </div>
  );
}
