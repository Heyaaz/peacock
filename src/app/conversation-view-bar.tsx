import type { ToolViewMode } from "../../shared/agent-contract";
import { t } from "../i18n";
import { Dropdown } from "./primitives";

interface ConversationViewBarProps {
  value: ToolViewMode;
  onChange: (mode: ToolViewMode) => void;
}

/**
 * The per-conversation display setting, on its own row above the transcript.
 * It is deliberately separate from the app-wide appearance settings: changing
 * it here affects only the conversation it belongs to.
 */
export function ConversationViewBar({ value, onChange }: ConversationViewBarProps) {
  return (
    <div className="conversation-view-bar">
      <span className="conversation-view-bar__label">{t("대화 표시 방식")}</span>
      <div className="conversation-view-picker">
        <Dropdown
          ariaLabel={t("대화 표시 방식")}
          value={value}
          onChange={onChange}
          options={[
            { value: "reader", label: t("리더"), description: t("한 줄 도구 행") },
            { value: "basic", label: t("요약"), description: t("도구 요약") },
            { value: "reasoning", label: t("기본"), description: t("도구 카드") },
            { value: "detailed", label: t("상세"), description: t("추론까지 펼침") },
          ]}
        />
      </div>
      <span className="conversation-view-bar__hint">{t("이 대화에만 적용")}</span>
    </div>
  );
}
