import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t, useLanguage } from "../i18n";
import { takeQuestionFocus } from "./question-focus";
import { questionFallbackSubmission, questionFallbackView, type QuestionFallbackAnswer } from "./question-fallback";
import type { QuestionCardProps } from "./question-card";

export function QuestionFailureCard({
  item,
  onAnswer,
  autoFocus = false,
  idempotencyKey,
}: Pick<QuestionCardProps, "item" | "onAnswer" | "autoFocus"> & { idempotencyKey: (gateId: string) => string }) {
  useLanguage();
  const view = questionFallbackView(item);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const card = useRef<HTMLElement>(null);

  const requestId = item.cli?.requestId;
  useEffect(() => {
    setSent(false);
  }, [item.status, item.error, item.id, requestId]);

  useEffect(() => {
    if (!autoFocus || !view.open) return;
    return takeQuestionFocus(card.current?.querySelector<HTMLElement>("button:not(:disabled), input"));
  }, [autoFocus, view.open, item.id]);

  function send(answer: QuestionFallbackAnswer): void {
    if (sent) return;
    const submission = questionFallbackSubmission(item, answer);
    if (!submission) return;
    setSent(true);
    onAnswer(item.id, submission, idempotencyKey(item.id));
  }

  return (
    <article
      ref={card}
      className="question-card question-card--fallback"
      data-render-failed="question"
      data-question-id={item.id}
    >
      <header className="question-card-head">
        <TriangleAlert size={13} aria-hidden="true" />
        <span>{t("질문")}</span>
      </header>
      {view.question ? <p className="question-card-line">{view.question}</p> : null}
      <small className="render-failed__note">{t("질문 카드를 그리지 못해 간단한 형태로 보여 드립니다.")}</small>
      {view.options.length > 0 ? (
        <div className="question-card-options" role="group" aria-label={t("질문")}>
          {view.options.map((label, index) => (
            <button
              key={`${index}:${label}`}
              type="button"
              className="question-option"
              disabled={sent}
              onClick={() => send({ kind: "option", label })}
            >
              <span className="question-option-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="question-option-label">{label}</span>
            </button>
          ))}
        </div>
      ) : null}
      {view.controls.length > 0 ? (
        <div className="question-other">
          {view.controls.map((control) => (
            <button
              key={control.id}
              type="button"
              className="question-submit"
              disabled={sent || !control.enabled}
              onClick={() => send({ kind: "control", id: control.id })}
            >
              {control.label}
            </button>
          ))}
        </div>
      ) : null}
      {view.text ? (
        <form
          className="question-other"
          onSubmit={(event) => {
            event.preventDefault();
            send({ kind: "text", text });
          }}
        >
          <input
            value={text}
            disabled={sent}
            aria-label={t("직접 입력")}
            placeholder={t("직접 입력")}
            onChange={(event) => setText(event.target.value)}
          />
          <button type="submit" className="question-submit" disabled={sent || !text.trim()}>
            {t("보내기")}
          </button>
        </form>
      ) : null}
      {typeof item.error === "string" && item.error ? (
        <p className="question-card-error" role="alert">
          {t(item.error)}
        </p>
      ) : null}
    </article>
  );
}
