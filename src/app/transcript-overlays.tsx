import type { TranscriptItem } from "../backend/types";
import { searchTranscriptItems } from "../transcript-utils";
import {
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toolDisplayName } from "./format";
import { t } from "../i18n";

export interface ApprovalBannerProps {
  pending: Extract<TranscriptItem, { kind: "tool" }>[];
  focusedId?: string;
  onReveal: (toolId: string) => void;
  onFocusChange: (toolId: string) => void;
}

export function ApprovalBanner({
  pending,
  focusedId,
  onReveal,
  onFocusChange,
}: ApprovalBannerProps) {
  if (pending.length === 0) return null;
  const focused = pending.find((tool) => tool.id === focusedId) ?? pending[0]!;
  return (
    <div className="approval-banner" role="status">
      <ShieldCheck size={14} />
      <span>
        {t("승인 대기")} {pending.length}{t("건 ·")} {toolDisplayName(focused.name)}
      </span>
      <button
        type="button"
        className="approval-banner-jump"
        onClick={() => onReveal(focused.id)}
      >
        {t("해당 위치로 이동")} </button>
      {pending.length > 1 && (
        <button
          type="button"
          className="approval-banner-next"
          onClick={() => {
            const index = pending.findIndex((tool) => tool.id === focused.id);
            const next = pending[(index + 1) % pending.length]!;
            onFocusChange(next.id);
            onReveal(next.id);
          }}
        >
          {t("다음 대기 (")}{pending.length})
        </button>
      )}
    </div>
  );
}

export interface ConversationFindBarProps {
  items: TranscriptItem[];
  onClose: () => void;
  onReveal: (itemId: string) => void;
}

export function ConversationFindBar({
  items,
  onClose,
  onReveal,
}: ConversationFindBarProps) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => searchTranscriptItems(items, query), [items, query]);
  const revealRef = useRef(onReveal);
  revealRef.current = onReveal;
  const boundedIndex = matches.length ? Math.min(index, matches.length - 1) : 0;
  const matchedId = matches[boundedIndex];

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (matchedId) revealRef.current(matchedId);
  }, [matchedId]);

  function step(delta: number): void {
    if (matches.length === 0) return;
    setIndex((current) => (Math.min(current, matches.length - 1) + delta + matches.length) % matches.length);
  }

  return (
    <div className="conversation-find" role="search">
      <Search size={14} />
      <input
        ref={inputRef}
        type="text"
        value={query}
        placeholder={t("이 대화에서 찾기")}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="conversation-find-count">
        {query.trim() ? `${matches.length === 0 ? 0 : boundedIndex + 1}/${matches.length}` : ""}
      </span>
      <button
        type="button"
        aria-label={t("이전 결과")}
        disabled={matches.length === 0}
        onClick={() => step(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label={t("다음 결과")}
        disabled={matches.length === 0}
        onClick={() => step(1)}
      >
        ↓
      </button>
      <button type="button" aria-label={t("닫기")} onClick={onClose}>
        <X size={14} />
      </button>
    </div>
  );
}
