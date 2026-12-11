import type { TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { humanRuntimeText, toolDisplayName, toolStatusLabel } from "./format";

/**
 * What a card says in place of itself when drawing it threw, and what the whole-window error screen
 * hands to someone who wants to report it. Plain functions: the boundaries in render-boundary.tsx
 * and app-error-boundary.tsx only place their results.
 */

/** Whether two lists of "what the card draws from" are the same, value by value. */
export function sameResetKeys(
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

/** The first line that has anything on it, cut to `max` characters with an ellipsis. */
export function firstLine(text: string, max = 140): string {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.trim() !== "")?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export interface ToolFailureLine {
  /** The call as its card names it: Bash, Edit, Web Search. */
  name: string;
  /** Where the call stands, in the card's own words. */
  status: string;
  /** The first line of its answer, or what it was asked to do when it has no answer yet. */
  result: string;
}

/**
 * The one line that takes a tool card's place: the call's name, where it stands, and its result.
 * Reads only fields every call has, so it survives whatever the card choked on.
 */
export function toolFailureLine(tool: Extract<TranscriptItem, { kind: "tool" }>): ToolFailureLine {
  const output = typeof tool.output === "string" ? firstLine(humanRuntimeText(tool.output)) : "";
  const description = typeof tool.description === "string" ? firstLine(tool.description) : "";
  return {
    name: toolDisplayName(String(tool.name ?? "")),
    status: toolStatusLabel(tool.status),
    result: output || description,
  };
}

/** Most of a message that is shown as plain text when its formatting could not be drawn. */
const FAILURE_TEXT_LIMIT = 4000;

/**
 * The words of a row whose card failed, so the reader still has them: a message's text, a note's
 * title and body, a summary, a question. A row that is only structure (a plan's steps, a tool) has none.
 */
export function itemFailureText(item: TranscriptItem): string {
  const record = item as unknown as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["title", "content", "summary", "question"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "" && !parts.includes(value)) parts.push(value);
  }
  const text = parts.join("\n\n");
  return text.length > FAILURE_TEXT_LIMIT ? `${text.slice(0, FAILURE_TEXT_LIMIT)}…` : text;
}

/** What a row is called in a line that could not draw it. */
export function itemKindLabel(item: TranscriptItem): string {
  switch (item.kind) {
    case "message":
      return t("메시지");
    case "thought":
      return t("추론");
    case "plan":
      return t("계획");
    case "question":
      return t("질문");
    default:
      return t("항목");
  }
}

/** A thrown value as one line, whatever it is. */
export function errorSummary(error: unknown): string {
  try {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
  } catch {
    return "(unprintable error)";
  }
}

export interface ErrorDetailsContext {
  /** When it happened. */
  at: Date;
  /** The app and its version, when the host said. */
  app?: string;
  /** The window's path; never its query or hash, which can hold a session or a token. */
  path?: string;
  userAgent?: string;
  /** React's own account of which components were drawing. */
  componentStack?: string;
}

const STACK_LINES = 24;
const DETAILS_LIMIT = 8000;

function trimLines(text: string, lines: number): string {
  const kept = text.split(/\r?\n/u).slice(0, lines);
  return kept.join("\n").trimEnd();
}

/**
 * The error screen's "세부 정보": what to paste into a report. Written in English and in a fixed
 * order because the person reading it is the one fixing it.
 */
export function errorDetails(error: unknown, context: ErrorDetailsContext): string {
  const lines = [`time: ${context.at.toISOString()}`];
  if (context.app) lines.push(`app: ${context.app}`);
  if (context.path) lines.push(`screen: ${context.path}`);
  if (context.userAgent) lines.push(`agent: ${context.userAgent}`);
  lines.push(`error: ${errorSummary(error)}`);
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  if (stack) lines.push("stack:", trimLines(stack, STACK_LINES));
  if (context.componentStack?.trim()) {
    lines.push("components:", trimLines(context.componentStack.replace(/^\n+/u, ""), STACK_LINES));
  }
  const text = lines.join("\n");
  return text.length > DETAILS_LIMIT ? `${text.slice(0, DETAILS_LIMIT)}…` : text;
}
