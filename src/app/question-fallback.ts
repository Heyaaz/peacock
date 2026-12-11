import type { QuestionActivity, QuestionSubmission } from "../backend/types";

/**
 * What is left of an open question when its card cannot be drawn: the words, the choices that send
 * one answer, a free-text answer, and a CLI question's own controls. Read defensively, because the
 * same row broke the card; a field of the wrong shape is a choice that is not offered, not another
 * failure.
 */
export interface QuestionFallbackView {
  question: string;
  /** Waiting for an answer, which is the only time anything below is offered. */
  open: boolean;
  /** Choices that send themselves. A workflow gate that takes several at once offers none. */
  options: string[];
  /** A free-text answer: a workflow gate's other field, or a CLI editor. */
  text: boolean;
  controls: { id: string; label: string; enabled: boolean }[];
}

export type QuestionFallbackAnswer =
  | { kind: "option"; label: string }
  | { kind: "text"; text: string }
  | { kind: "control"; id: string };

function cliOf(item: QuestionActivity): { requestId: string; editor: boolean; controls: unknown } | undefined {
  const cli: unknown = item.cli;
  if (!cli || typeof cli !== "object") return undefined;
  const record = cli as Record<string, unknown>;
  if (typeof record.requestId !== "string" || record.requestId === "") return undefined;
  return { requestId: record.requestId, editor: record.interaction !== "selector", controls: record.controls };
}

export function questionFallbackView(item: QuestionActivity): QuestionFallbackView {
  const open = item.answerable === true && (item.status === "pending" || item.status === "rejected");
  const question = typeof item.question === "string" ? item.question : "";
  if (!open) return { question, open, options: [], text: false, controls: [] };
  const labels = (Array.isArray(item.options) ? item.options : []).flatMap((option: unknown) => {
    const label = (option as { label?: unknown } | null)?.label;
    return typeof label === "string" && label !== "" ? [label] : [];
  });
  const cli = cliOf(item);
  if (!cli) {
    // A gate that takes several choices at once cannot be answered one click at a time.
    return { question, open, options: item.multi ? [] : labels, text: true, controls: [] };
  }
  const controls = (Array.isArray(cli.controls) ? cli.controls : []).flatMap((control: unknown) => {
    const { id, label, enabled } = (control ?? {}) as { id?: unknown; label?: unknown; enabled?: unknown };
    return typeof id === "string" && typeof label === "string" ? [{ id, label, enabled: enabled === true }] : [];
  });
  return { question, open, options: cli.editor ? [] : labels, text: cli.editor, controls };
}

/**
 * The submission for one answer, in the shape the full card sends it: a workflow gate's selection
 * or free text, or a CLI answer bound to the request that was on screen. Null when there is nothing
 * to send (blank text, an unusable control).
 */
export function questionFallbackSubmission(
  item: QuestionActivity,
  answer: QuestionFallbackAnswer,
): QuestionSubmission | null {
  const cli = cliOf(item);
  if (answer.kind === "control") {
    if (!cli) return null;
    return { selected: [], cli: { requestId: cli.requestId, answer: { kind: "control", controlId: answer.id } } };
  }
  const value = answer.kind === "option" ? answer.label : answer.text;
  if (!value.trim()) return null;
  if (cli) return { selected: [], cli: { requestId: cli.requestId, answer: { kind: "value", value } } };
  return answer.kind === "option" ? { selected: [value] } : { selected: [], custom: value.trim() };
}
