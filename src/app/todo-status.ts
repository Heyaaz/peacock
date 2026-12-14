import type { TranscriptItem } from "../backend/types";

export const TODO_STATUS_MARKERS = {
  in_progress: "◐",
  pending: "○",
  completed: "✓",
  abandoned: "⊘",
} as const;

export const TODO_STATUS_LABELS = {
  in_progress: "in progress",
  pending: "pending",
  completed: "completed",
  abandoned: "abandoned",
} as const;

export type TodoStatus = keyof typeof TODO_STATUS_MARKERS;

const TODO_STATUS_ORDER: readonly TodoStatus[] = [
  "in_progress",
  "pending",
  "completed",
  "abandoned",
];
export const TODO_UNKNOWN_MARKER = "•";

export const TODO_COUNT_KEYS: readonly (TodoStatus | "other")[] = [
  ...TODO_STATUS_ORDER,
  "other",
];

const TODO_STATUS_KEYS: ReadonlySet<string> = new Set(TODO_STATUS_ORDER);

export function todoStatusKey(status: string | undefined): TodoStatus | undefined {
  const value = status?.trim().toLowerCase();
  return value && TODO_STATUS_KEYS.has(value) ? (value as TodoStatus) : undefined;
}

export function todoStatusView(status: string | undefined): { marker: string; key: string } {
  const key = todoStatusKey(status);
  return key
    ? { marker: TODO_STATUS_MARKERS[key], key }
    : { marker: TODO_UNKNOWN_MARKER, key: "unknown" };
}

export function isEmptyTodoSnapshot(item: TranscriptItem): boolean {
  return (
    item.kind === "system" &&
    item.sourceType?.trim() === "todo.list" &&
    item.todoPhases !== undefined &&
    item.todoPhases.every((phase) => (phase.tasks ?? []).length === 0)
  );
}
