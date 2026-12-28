import { X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { ToolViewMode } from "../../shared/agent-contract";
import { setLanguageMode, t, useLanguageMode, type LanguageMode } from "../i18n";
import { readStoredTheme, setThemeMode, type ThemeMode } from "../theme";
import { PhonePushSetting } from "./phone-push-toggle";
import { useAutoWake, type AutoWakeTarget } from "./use-auto-wake";
import { ConnectionSwitch } from "./remote-access-panel";
import "./phone-sheets.css";

interface ChoiceOption<T extends string> {
  value: T;
  label: string;
}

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

function SessionWakeRow({ title, ...target }: AutoWakeTarget & { title: string }) {
  const { enabled, saving, error, change } = useAutoWake(target);
  const labelId = useId();
  return (
    <div className="phone-settings-row phone-push">
      <div className="phone-push__head">
        <span className="phone-settings-row__label" id={labelId}>
          {t("일꾼이 끝나면 자동으로 이어가기")}
        </span>
        <ConnectionSwitch
          checked={enabled}
          disabled={saving}
          labelledBy={labelId}
          onToggle={() => void change(!enabled)}
          name="auto-wake"
        />
      </div>
      <p className="phone-push__hint">{t`'${title}' 세션에만 적용되고 Mac에 저장됩니다.`}</p>
      {error && (
        <p className="phone-push__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export interface PhoneSettingsSheetProps {
  toolViewMode: ToolViewMode;
  onToolViewModeChange: (mode: ToolViewMode) => void;
  onClose: () => void;
  autoWake?: AutoWakeTarget & { title: string };
}

export function PhoneSettingsSheet({
  toolViewMode,
  onToolViewModeChange,
  onClose,
  autoWake,
}: PhoneSettingsSheetProps) {
  const languageMode = useLanguageMode();
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => readStoredTheme());

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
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
            <p>
              {autoWake
                ? t("세션 설정을 뺀 나머지는 이 휴대폰에만 저장됩니다.")
                : t("이 휴대폰에만 저장됩니다. Mac의 설정은 바뀌지 않습니다.")}
            </p>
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
        {autoWake && <SessionWakeRow key={autoWake.sessionId} {...autoWake} />}
      </section>
    </div>
  );
}
