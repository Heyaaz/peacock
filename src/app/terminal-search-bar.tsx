import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { t } from "../i18n";

export interface TerminalSearchBarProps {
  query: string;
  caseSensitive: boolean;
  regex?: boolean;
  supportsRegex?: boolean;
  matchCount: number;
  activeIndex: number;
  limited?: boolean;
  error?: string;
  onQueryChange: (query: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleRegex?: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

export function TerminalSearchBar({
  query,
  caseSensitive,
  regex = false,
  supportsRegex = false,
  matchCount,
  activeIndex,
  limited = false,
  error,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onNext,
  onPrevious,
  onClose,
}: TerminalSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const countText = error
    ? t("오류")
    : !query
      ? ""
      : matchCount === 0
        ? t("0건")
        : `${activeIndex + 1} / ${matchCount}${limited ? "+" : ""}`;

  return (
    <div
      className="terminal-search-bar"
      role="search"
      aria-label={t("터미널 검색")}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="terminal-search-bar__input"
        aria-label={t("터미널 검색")}
        placeholder={t("터미널에서 검색…")}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (event.shiftKey) onPrevious();
            else onNext();
          }
        }}
      />
      <button
        type="button"
        className={`terminal-search-bar__toggle ${caseSensitive ? "is-active" : ""}`}
        aria-label={t("대소문자 구분")}
        aria-pressed={caseSensitive}
        title={t("대소문자 구분")}
        onClick={onToggleCaseSensitive}
      >
        Aa
      </button>
      {supportsRegex && onToggleRegex && (
        <button
          type="button"
          className={`terminal-search-bar__toggle ${regex ? "is-active" : ""}`}
          aria-label={t("정규식 사용")}
          aria-pressed={regex}
          title={t("정규식 사용")}
          onClick={onToggleRegex}
        >
          .*
        </button>
      )}
      {countText && (
        <span
          className={`terminal-search-bar__count ${error ? "is-error" : ""}`}
          title={error}
          aria-live="polite"
        >
          {countText}
        </span>
      )}
      <button
        type="button"
        className="terminal-search-bar__button"
        aria-label={t("이전 결과")}
        title={t("이전 결과 (Shift+Enter)")}
        disabled={matchCount === 0}
        onClick={onPrevious}
      >
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="terminal-search-bar__button"
        aria-label={t("다음 결과")}
        title={t("다음 결과 (Enter)")}
        disabled={matchCount === 0}
        onClick={onNext}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="terminal-search-bar__button"
        aria-label={t("검색 닫기")}
        title={t("검색 닫기 (Esc)")}
        onClick={onClose}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
