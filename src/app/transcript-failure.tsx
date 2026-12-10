import { TriangleAlert } from "lucide-react";
import { useRef } from "react";
import type { ToolActivity, TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { clickMayAnswer } from "./approval-choice";
import { PlainFailureLine, PlainTextFallback } from "./render-boundary";
import { itemFailureText, itemKindLabel, toolFailureLine } from "./render-failure";
import { permissionChoiceLabel } from "./transcript-tool-card";
import { useSettledClick } from "./use-approval-choice";

/**
 * What stands in for a transcript row that threw while drawing.
 *
 * A tool call becomes one line (its name, where it stands, its result). A call that is waiting
 * for an answer keeps its choices: a card that could not be drawn must not leave the agent
 * waiting for a decision nobody can make.
 */
export function ToolFailureLine({
  tool,
  onResolve,
}: {
  tool: ToolActivity;
  onResolve?: (toolId: string, optionId: string) => void;
}) {
  const line = toolFailureLine(tool);
  const options =
    tool.status === "approval-required" && onResolve && Array.isArray(tool.permissionOptions)
      ? tool.permissionOptions
      : [];
  const card = useRef<HTMLElement>(null);
  const settledClick = useSettledClick(card, options.length > 0);
  return (
    <article ref={card} className="render-failed render-failed--tool" data-render-failed="tool">
      <TriangleAlert size={13} aria-hidden="true" />
      <span className="render-failed__line">
        <strong>{line.name}</strong>
        <span>{line.status}</span>
        {line.result ? <span className="render-failed__result">{line.result}</span> : null}
      </span>
      <small>{t("이 도구 카드를 그리지 못해 한 줄로 줄였습니다.")}</small>
      {options.length > 0 && onResolve ? (
        <div className="render-failed__options" role="group" aria-label={t("승인 선택지")}>
          {options.map((option) => (
            <button
              key={option.optionId}
              type="button"
              className={option.kind === "allow_once" ? "button-primary" : "button-secondary"}
              onClick={(event) => {
                if (!clickMayAnswer(event.detail, settledClick())) return;
                onResolve(tool.id, option.optionId);
              }}
            >
              {permissionChoiceLabel(option)}
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

/** A row that is not a tool call: its words as plain text when it has any, else the plain line. */
export function ItemFailureLine({
  item,
  onResolveTool,
}: {
  item: TranscriptItem;
  onResolveTool?: (toolId: string, optionId: string) => void;
}) {
  if (item.kind === "tool") return <ToolFailureLine tool={item} onResolve={onResolveTool} />;
  const text = itemFailureText(item);
  if (!text) return <PlainFailureLine />;
  return (
    <article className="render-failed render-failed--item" data-render-failed="item">
      <TriangleAlert size={13} aria-hidden="true" />
      <span className="render-failed__line">
        <strong>{itemKindLabel(item)}</strong>
        <span>{t("서식 없이 표시합니다")}</span>
      </span>
      <PlainTextFallback text={text} />
    </article>
  );
}
