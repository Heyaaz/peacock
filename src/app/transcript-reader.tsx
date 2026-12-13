import type { TranscriptItem } from "../backend/types";
import {
  readerToolSummary,
  type ReaderToolKind,
  type ReaderToolSummary,
} from "../transcript-utils";
import {
  Bot,
  ChevronDown,
  FilePlus,
  FileText,
  ListChecks,
  Pencil,
  Search,
  TerminalSquare,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { t, useLanguage } from "../i18n";
import { toolDisplayName, toolStatusLabel } from "./format";
import { DiffView } from "./primitives";
import { TranscriptItemView } from "./transcript-item-view";
import type { TranscriptProps } from "./transcript";
import "./reader-rows.css";

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/**
 * A call a reader row may show on its own: no approval to answer, no failure
 * to read, and no detail that only the full card can reach (artifacts, images,
 * a subagent's inspector, a stop control, or a result longer than the inline
 * preview).
 */
export function readerToolNeedsCard(
  tool: ToolItem,
  summary: ReaderToolSummary,
  actions: { hasStop?: boolean; hasRevealInspector?: boolean } = {},
): boolean {
  if (
    tool.status === "approval-required" ||
    tool.status === "failed" ||
    tool.status === "denied"
  )
    return true;
  if (tool.images?.length || tool.subagents?.length) return true;
  if (tool.inputArtifactId || tool.outputArtifactId || tool.artifactRefs?.length)
    return true;
  if (tool.userShell || tool.autoDecision) return true;
  if (tool.stoppable && tool.status === "running" && actions.hasStop) return true;
  if (summary.kind === "task" && actions.hasRevealInspector) return true;
  return summary.omittedLines > 0;
}

interface ReaderRowVisual {
  icon: ReactNode;
  verb: string;
}

function readerRowVisual(kind: ReaderToolKind, name: string): ReaderRowVisual {
  switch (kind) {
    case "bash":
      return { icon: <TerminalSquare size={14} />, verb: "Bash" };
    case "read":
      return { icon: <FileText size={14} />, verb: t("읽기") };
    case "edit":
      return { icon: <Pencil size={14} />, verb: t("편집") };
    case "write":
      return { icon: <FilePlus size={14} />, verb: t("쓰기") };
    case "search":
      return { icon: <Search size={14} />, verb: t("검색") };
    case "task":
      return { icon: <Bot size={14} />, verb: toolDisplayName(name) };
    case "todo":
      return { icon: <ListChecks size={14} />, verb: t("할 일") };
    default:
      return { icon: <TerminalSquare size={14} />, verb: toolDisplayName(name) };
  }
}

/** "0.0s" for short calls, whole seconds after ten, minutes after one. */
function readerDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function ReaderToolRow({
  tool,
  onResolveTool,
  onReadArtifact,
  autoDenyHint,
  onRevealInspector,
  onStopTool,
}: {
  tool: ToolItem;
  onResolveTool: TranscriptProps["onResolveTool"];
  onReadArtifact: TranscriptProps["onReadArtifact"];
  autoDenyHint?: TranscriptProps["autoDenyHint"];
  onRevealInspector?: TranscriptProps["onRevealInspector"];
  onStopTool?: TranscriptProps["onStopTool"];
}) {
  const [open, setOpen] = useState(false);
  const summary = readerToolSummary(tool);
  const visual = readerRowVisual(summary.kind, tool.name);
  const needsCard = readerToolNeedsCard(tool, summary, {
    hasStop: Boolean(onStopTool),
    hasRevealInspector: Boolean(onRevealInspector),
  });
  const detail = summary.diff ?? summary.output;
  const target =
    summary.kind === "bash"
      ? summary.command ?? tool.description
      : summary.target ?? summary.command ?? tool.description;
  const rowTitle = summary.detail
    ? `${tool.description} · ${summary.detail}`
    : tool.description;
  const showStatus =
    tool.status !== "completed" && tool.status !== "approved";
  const duration =
    tool.status === "completed" && tool.durationMs !== undefined
      ? readerDuration(tool.durationMs)
      : undefined;
  const content = (
    <>
      <span className="reader-tool-icon" aria-hidden="true">
        {visual.icon}
      </span>
      <span className="reader-tool-verb">{visual.verb}</span>
      {summary.added > 0 && (
        <span className="reader-tool-added">+{summary.added}</span>
      )}
      {summary.removed > 0 && (
        <span className="reader-tool-removed">−{summary.removed}</span>
      )}
      <span className="reader-tool-target" title={rowTitle}>
        {target}
      </span>
      {showStatus && (
        <span className={`reader-tool-status reader-tool-status--${tool.status}`}>
          {tool.status === "running" && <span className="mini-spinner" />}
          {toolStatusLabel(tool.status)}
        </span>
      )}
      {duration && <span className="reader-tool-duration">{duration}</span>}
      {detail && (
        <ChevronDown
          size={12}
          className={`reader-tool-chevron${open ? " is-open" : ""}`}
          aria-hidden="true"
        />
      )}
    </>
  );
  return (
    <div
      className={`transcript-entry reader-tool-entry${needsCard ? " reader-tool-entry--card" : ""}`}
      id={`transcript-${encodeURIComponent(tool.id)}`}
    >
      {needsCard ? (
        <TranscriptItemView
          item={tool}
          onResolveTool={onResolveTool}
          onReadArtifact={onReadArtifact}
          autoDenyHint={tool.status === "denied" ? autoDenyHint : undefined}
          onRevealInspector={onRevealInspector}
          onStopTool={onStopTool}
        />
      ) : detail ? (
        <>
          <button
            type="button"
            className="reader-tool-row"
            aria-expanded={open}
            title={rowTitle}
            onClick={() => setOpen((value) => !value)}
          >
            {content}
          </button>
          {open && (
            <div className="reader-tool-detail">
              {summary.diff ? (
                <DiffView diff={summary.diff} path={summary.target} />
              ) : (
                <pre className="reader-tool-result">{summary.output}</pre>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="reader-tool-row reader-tool-row--static" title={rowTitle}>
          {content}
        </div>
      )}
    </div>
  );
}

/** A run of tool calls as compact reader rows. */
export function ReaderToolRun({
  items,
  onResolveTool,
  onReadArtifact,
  autoDenyHint,
  onRevealInspector,
  onStopTool,
}: {
  items: ToolItem[];
  onResolveTool: TranscriptProps["onResolveTool"];
  onReadArtifact: TranscriptProps["onReadArtifact"];
  autoDenyHint?: TranscriptProps["autoDenyHint"];
  onRevealInspector?: TranscriptProps["onRevealInspector"];
  onStopTool?: TranscriptProps["onStopTool"];
}) {
  useLanguage();
  return (
    <div className="transcript-entry reader-run">
      {items.map((tool) => (
        <ReaderToolRow
          key={tool.id}
          tool={tool}
          onResolveTool={onResolveTool}
          onReadArtifact={onReadArtifact}
          autoDenyHint={autoDenyHint}
          onRevealInspector={onRevealInspector}
          onStopTool={onStopTool}
        />
      ))}
    </div>
  );
}
