import { ShieldCheck } from "lucide-react";
import { useRef, useState } from "react";
import type { TrustAnswer, TrustDecision, TrustPrompt } from "../../shared/agent-contract";
import { t } from "../i18n";
import { clickMayAnswer } from "./approval-choice";
import { humanErrorMessage } from "./format";
import { useSettledClick } from "./use-approval-choice";
import "./approval-dock.css";

export function TrustPromptCard({
  prompt,
  onAnswer,
}: {
  prompt: TrustPrompt;
  onAnswer: (decision: TrustDecision) => Promise<TrustAnswer>;
}) {
  const card = useRef<HTMLElement | null>(null);
  const settledClick = useSettledClick(card, true);
  const [sent, setSent] = useState(false);
  const [notice, setNotice] = useState("");

  async function answer(decision: TrustDecision, detail: number): Promise<void> {
    if (!clickMayAnswer(detail, settledClick())) return;
    setSent(true);
    setNotice("");
    try {
      const outcome = await onAnswer(decision);
      if (outcome === "answer-on-host") setNotice(t("Mac에서 답해 주세요."));
      if (outcome === "stale") setSent(false);
    } catch (error) {
      setSent(false);
      setNotice(humanErrorMessage(error));
    }
  }

  const title = prompt.repository ? t("이 저장소를 신뢰할까요?") : t("이 폴더를 신뢰할까요?");

  return (
    <section className="approval-dock approval-dock--trust" aria-label={title} ref={card}>
      <header className="approval-dock-head">
        <ShieldCheck size={14} aria-hidden="true" />
        <div className="approval-dock-heading">
          <strong>{title}</strong>
        </div>
      </header>
      <div className="approval-dock-body">
        <code className="approval-dock-path">{prompt.path}</code>
        {prompt.workspace && (
          <>
            <small className="approval-dock-note">{t("작업 폴더")}</small>
            <code className="approval-dock-path">{prompt.workspace}</code>
          </>
        )}
        <small className="approval-dock-note">
          {prompt.repository ? t("저장소 전체를 신뢰하며, 신뢰는 계속 저장됩니다.") : t("신뢰는 이 폴더에 계속 저장됩니다.")}
        </small>
      </div>
      <footer className="approval-dock-actions">
        {notice && (
          <span className="approval-dock-hint" role="status">
            {notice}
          </span>
        )}
        <div className="approval-dock-options">
          <button type="button" className="button-primary" disabled={sent} onClick={(event) => void answer("trust", event.detail)}>
            {t("신뢰하고 시작")}
          </button>
          <button type="button" className="button-secondary" disabled={sent} onClick={(event) => void answer("cancel", event.detail)}>
            {t("취소")}
          </button>
        </div>
      </footer>
    </section>
  );
}
