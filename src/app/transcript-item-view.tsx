import type { TranscriptItem } from "../backend/types";
import { QuestionCard } from "./question-card";
import {
  attachmentSummaryText,
  copyableMessageText,
  parseSkillInvocation,
} from "../transcript-utils";
import { Brain, Check, ChevronDown, ListChecks, Paperclip } from "lucide-react";
import { memo, useContext } from "react";
import { httpUrls } from "./format";
import { LightboxImage } from "./image-lightbox";
import { noteNudgeWin } from "./nudge-store";
import { LinkPreviewCard, MessageCopyButton } from "./primitives";
import { SkillInvocation, SkillPromptCard, type SkillArgsView } from "./skill-activity";
import { t, useLanguage } from "../i18n";
import { BranchSummaryCard, CompactionCard, SystemNoticeCard } from "./transcript-cards";
import { MarkdownBody, StreamingMarkdown } from "./transcript-markdown";
import { TodoCard } from "./transcript-todo";
import { ToolCard } from "./transcript-tool-card";
import type { TranscriptProps } from "./transcript";
import { AssistantAgentKindContext, AssistantNameContext } from "./assistant-name";
import { AgentMark } from "./agent-mark";
import { CardBoundary } from "./render-boundary";
import { ItemFailureLine } from "./transcript-failure";

export function ThoughtCard({
  item,
  expanded,
  compact = false,
  onToggle,
}: {
  item: Extract<TranscriptItem, { kind: "thought" }>;
  expanded: boolean;
  compact?: boolean;
  onToggle?: () => void;
}) {
  const assistant = useContext(AssistantNameContext) || t("에이전트");
  const elapsed =
    !item.streaming && item.durationMs !== undefined
      ? t`${Math.max(1, Math.round(item.durationMs / 1000))}초 생각함`
      : t("추론");
  if (compact) {
    return (
      <article className={`thought-card thought-card--reader ${item.streaming ? "is-streaming" : ""}`}>
        <header>
          <Brain size={14} />
          <span>{elapsed}</span>
          {!item.streaming && (
            <button
              type="button"
              className="thought-toggle"
              aria-expanded={expanded}
              aria-label={expanded ? t("접기") : t("펼치기")}
              onClick={onToggle}
            >
              <ChevronDown size={12} className={expanded ? "is-open" : undefined} />
            </button>
          )}
        </header>
        {expanded && (
          <div className={`thought-content ${item.streaming ? "is-streaming" : "markdown-body"}`}>
            {item.streaming ? item.content : <MarkdownBody>{item.content}</MarkdownBody>}
          </div>
        )}
      </article>
    );
  }
  return (
    <article className={`thought-card ${item.streaming ? "is-streaming" : ""}`}>
      <header>
        <Brain size={15} />
        <strong>{assistant}</strong>
        <span>{elapsed}</span>
        {!item.streaming && (
          <button
            type="button"
            className="thought-toggle"
            onClick={onToggle}
          >
            {expanded ? t("접기") : t("펼치기")}
          </button>
        )}
      </header>
      {expanded && (
        <div
          className={`thought-content ${item.streaming ? "is-streaming" : "markdown-body"}`}
        >
          {item.streaming ? (
            item.content
          ) : (
            <MarkdownBody>{item.content}</MarkdownBody>
          )}
        </div>
      )}
    </article>
  );
}


type TranscriptItemViewProps = {
  item: TranscriptItem;
  newestReply?: boolean;
  thoughtsExpanded?: boolean;
  readerThoughts?: boolean;
  skillArgsView?: SkillArgsView;
  onToggleThoughtsExpanded?: () => void;
  onResolveTool: TranscriptProps["onResolveTool"];
  onAnswerQuestion?: TranscriptProps["onAnswerQuestion"];
  onReadArtifact: TranscriptProps["onReadArtifact"];
  autoDenyHint?: TranscriptProps["autoDenyHint"];
  onRetryLastRequest?: TranscriptProps["onRetryLastRequest"];
  onRevealInspector?: TranscriptProps["onRevealInspector"];
  onStopTool?: TranscriptProps["onStopTool"];
};

export const TranscriptItemView = memo(function TranscriptItemView(props: TranscriptItemViewProps) {
  return (
    <CardBoundary
      name={`transcript ${props.item.kind}`}
      resetKeys={[props.item, props.thoughtsExpanded, props.readerThoughts, props.skillArgsView]}
      fallback={<ItemFailureLine item={props.item} onResolveTool={props.onResolveTool} />}
    >
      <TranscriptItemBody {...props} />
    </CardBoundary>
  );
});

function TranscriptItemBody({
  item,
  newestReply = false,
  thoughtsExpanded = false,
  readerThoughts = false,
  skillArgsView = "line",
  onToggleThoughtsExpanded,
  onResolveTool,
  onAnswerQuestion,
  onReadArtifact,
  autoDenyHint,
  onRetryLastRequest,
  onRevealInspector,
  onStopTool,
}: TranscriptItemViewProps) {
  useLanguage();
  const assistant = useContext(AssistantNameContext) || t("에이전트");
  const assistantKind = useContext(AssistantAgentKindContext);
  if (item.kind === "message") {
    const copyText = copyableMessageText(item.content);
    const attachments = attachmentSummaryText(item.content);
    const skill = item.role === "user" ? parseSkillInvocation(copyText) : undefined;
    return (
      <article className={`message message--${item.role}${skill ? " message--skill" : ""}`}>
        {item.role === "assistant" && (
          <div className="message-author">
            <span className="assistant-mark">
              <AgentMark agentKind={assistantKind} />
            </span>
            <strong>{assistant}</strong>
            <time>{item.createdAt}</time>
          </div>
        )}
        {(item.content || item.streaming) && (item.role === "assistant" || copyText || attachments.length === 0) && (
          <div
            className={`message-body ${item.role === "assistant" ? "markdown-body" : ""}`}
          >
            {skill ? (
              <SkillInvocation name={skill.name} args={skill.args} initialView={skillArgsView} />
            ) : item.content ? (
              item.role === "assistant" ? (
                item.streaming ? (
                  <StreamingMarkdown content={item.content} />
                ) : (
                  <MarkdownBody>{item.content}</MarkdownBody>
                )
              ) : (
                copyText || item.content
              )
            ) : null}
          </div>
        )}
        {item.images && item.images.length > 0 && (
          <div className="message-images">
            {item.images.map((image) => (
              <LightboxImage
                key={image.id}
                src={`data:${image.mimeType};base64,${image.data}`}
                alt={image.name}
                title={image.name}
              />
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <ul className="message-attachments">
            {attachments.map((name) => (
              <li key={name}>
                <Paperclip size={12} aria-hidden />
                <span>{name}</span>
              </li>
            ))}
          </ul>
        )}
        {item.role === "user" &&
          httpUrls(item.content).map((url) => (
            <LinkPreviewCard key={url} url={url} />
          ))}
        {item.role === "user" && (
          <div className="message-meta message-meta--on-hover">
            <time className="user-time">{item.createdAt}</time>
            {copyText ? <MessageCopyButton text={copyText} /> : null}
          </div>
        )}
        {item.role === "assistant" && !item.streaming && copyText ? (
          <div
            className={`message-meta message-meta--assistant${newestReply ? "" : " message-meta--on-hover"}`}
          >
            <MessageCopyButton
              text={copyText}
              onCopied={() => noteNudgeWin("result_copied")}
            />
          </div>
        ) : null}
      </article>
    );
  }

  if (item.kind === "notice") {
    const isRunFailure = item.id.startsWith("gjc-error-");
    if (item.hideTitle)
      return (
        <article className={`notice-card notice-card--untitled notice-card--${item.tone}`}>
          <Check size={16} />
          <div className="notice-card-markdown markdown-body">
            <MarkdownBody>{item.content}</MarkdownBody>
          </div>
        </article>
      );
    return (
      <article className={`notice-card notice-card--${item.tone}`}>
        <Check size={16} />
        <span>
          <strong>{t(item.title)}</strong>
          <small>{t(item.content)}</small>
        </span>
        {isRunFailure && onRetryLastRequest && (
          <button
            type="button"
            className="notice-card-retry"
            onClick={() => onRetryLastRequest(item.sessionId)}
          >
            {t("다시 시도")} </button>
        )}
      </article>
    );
  }

  if (item.kind === "compaction") {
    return <CompactionCard item={item} />;
  }

  if (item.kind === "branch_summary") {
    return <BranchSummaryCard item={item} />;
  }

  if (item.kind === "system") {
    if (item.sourceType?.trim() === "skill-prompt") {
      return <SkillPromptCard item={item} />;
    }
    if (item.sourceType?.trim() === "todo.list" && item.todoPhases) {
      return <TodoCard item={item} />;
    }
    return <SystemNoticeCard item={item} />;
  }

  if (item.kind === "thought") {
    return (
      <ThoughtCard
        item={item}
        expanded={thoughtsExpanded}
        compact={readerThoughts}
        onToggle={onToggleThoughtsExpanded}
      />
    );
  }

  if (item.kind === "question") {
    return (
      <QuestionCard
        item={item}
        onAnswer={onAnswerQuestion ?? (() => undefined)}
        answeredAbove
      />
    );
  }

  if (item.kind === "plan") {
    return (
      <article className="plan-card">
        <header>
          <ListChecks size={15} />
          <strong>{t("계획")}</strong>
          <span>
            {
              item.entries.filter((entry) => entry.status === "completed")
                .length
            }
            /{item.entries.length}
          </span>
        </header>
        <ol>
          {item.entries.map((entry, index) => (
            <li
              key={`${index}-${entry.content}`}
              className={`plan-entry--${entry.status}`}
            >
              <span />
              {entry.content}
            </li>
          ))}
        </ol>
      </article>
    );
  }

  return (
    <ToolCard
      tool={item}
      onResolve={onResolveTool}
      onReadArtifact={onReadArtifact}
      autoDenyHint={item.kind === "tool" && item.status === "denied" ? autoDenyHint : undefined}
      onRevealInspector={onRevealInspector}
      onStop={onStopTool}
    />
  );
}
