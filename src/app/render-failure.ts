import type { TranscriptItem } from "../backend/types";
import { t } from "../i18n";
import { humanRuntimeText, toolDisplayName, toolStatusLabel } from "./format";


export function sameResetKeys(
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

export function firstLine(text: string, max = 140): string {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.trim() !== "")?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export interface ToolFailureLine {
  name: string;
  status: string;
  result: string;
}

export function toolFailureLine(tool: Extract<TranscriptItem, { kind: "tool" }>): ToolFailureLine {
  const output = typeof tool.output === "string" ? firstLine(humanRuntimeText(tool.output)) : "";
  const description = typeof tool.description === "string" ? firstLine(tool.description) : "";
  return {
    name: toolDisplayName(String(tool.name ?? "")),
    status: toolStatusLabel(tool.status),
    result: output || description,
  };
}

const FAILURE_TEXT_LIMIT = 4000;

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

export function errorSummary(error: unknown): string {
  try {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
  } catch {
    return "(unprintable error)";
  }
}

export interface ErrorDetailsContext {
  at: Date;
  app?: string;
  path?: string;
  userAgent?: string;
  componentStack?: string;
}

const STACK_LINES = 24;
const DETAILS_LIMIT = 8000;

function trimLines(text: string, lines: number): string {
  const kept = text.split(/\r?\n/u).slice(0, lines);
  return kept.join("\n").trimEnd();
}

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
