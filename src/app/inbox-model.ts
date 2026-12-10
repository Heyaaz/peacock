import type {
  Automation,
  AutomationRun,
} from "../../shared/automation-ipc";
import { reachesInbox } from "../../shared/automation-fatigue";
import { sessionAttentionGroup } from "../../shared/desktop-integration";
import type { AgentSession, TranscriptItem } from "../backend/types";
import { disabledReasonText } from "./automation-model";
import { directoryName } from "./format";
import { projectNameOf, projectPathOf, type ProjectGroup } from "./project-model";

/**
 * The inbox splits the rail's "needs input" group in two for display: an approval
 * is answered in place, a failure has to be read first, and mixing them hid which
 * kind of work was waiting.
 */
export type InboxSectionId = "waiting" | "failed" | "completed" | "working";

export const INBOX_SECTION_ORDER: readonly InboxSectionId[] = [
  "waiting",
  "failed",
  "completed",
  "working",
];

/**
 * Automation runs have no read state of their own, so a finished run stays in the
 * inbox for this long instead of piling up every run the service has kept.
 */
export const AUTOMATION_RUN_WINDOW_MS = 24 * 60 * 60 * 1000;

interface InboxItemBase {
  /** Unique across both kinds: a run id and a session id may collide. */
  key: string;
  section: InboxSectionId;
  title: string;
  /** The project's name, for display. Two projects can share one: the group is told apart by `projectPath`. */
  project: string;
  /** The project's root path, which is what rows are grouped by. */
  projectPath: string;
  /** One line of what the work last said, when it is known without a read. */
  preview?: string;
  /** When the item last changed, for ordering and the elapsed label. */
  at?: number;
}

export type InboxItem =
  | (InboxItemBase & { kind: "session"; session: AgentSession })
  | (InboxItemBase & {
      kind: "automation-run";
      section: "failed" | "completed";
      run: AutomationRun;
      at: number;
    });

/** One project's rows inside a section, in the section's own order. */
export interface InboxGroup {
  /** The project's root path: the group's key. */
  path: string;
  /** The project's name, for display. */
  project: string;
  items: InboxItem[];
}

export interface InboxSection {
  id: InboxSectionId;
  /** Every row of the section, folded or not: the header and the badge count these. */
  items: InboxItem[];
  /** The same rows split by project, the project with the newest row first. */
  groups: InboxGroup[];
}

/**
 * How many rows one project's group shows before the rest open in place under "N개 더 보기",
 * and how many project groups a section shows before the rest open the same way.
 *
 * A long inbox stays short: the first screen is the same few rows whatever the count. Nothing is
 * dropped; every row is a click away, and the counts are of everything, folded or not.
 */
export const INBOX_GROUP_ROWS_SHOWN = 3;
export const INBOX_SECTION_GROUPS_SHOWN = 3;

export interface InboxInput {
  /** Every session the backend reports, across all projects. */
  sessions: readonly AgentSession[];
  projects: readonly ProjectGroup[];
  /** Transcripts this window already holds; the inbox never reads one itself. */
  transcripts?: Readonly<Record<string, readonly TranscriptItem[] | undefined>>;
  automations?: readonly Automation[];
  runs?: readonly AutomationRun[];
  now: number;
}

/** Null when the session has nothing for the inbox: finished and already read. */
export function inboxSectionOf(
  session: Pick<AgentSession, "status" | "phase" | "unread">,
): InboxSectionId | null {
  const group = sessionAttentionGroup(session);
  if (group === "needs-input")
    return session.status === "failed" ? "failed" : "waiting";
  if (group === "working") return "working";
  return session.unread ? "completed" : null;
}

/**
 * The first line of the newest assistant reply, with the Markdown that would read
 * as noise in a one-line preview stripped.
 */
export function lastReplyLine(
  items: readonly TranscriptItem[] | undefined,
): string | undefined {
  if (!items) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "message" || item.role !== "assistant") continue;
    const line = firstLine(item.content);
    if (line) return line;
  }
  return undefined;
}

function firstLine(text: string): string | undefined {
  for (const raw of text.split("\n")) {
    const line = raw
      .trim()
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/u, "")
      .trim();
    if (line && !line.startsWith("```")) return line;
  }
  return undefined;
}

function runPreview(run: AutomationRun): string | undefined {
  // The report that switched the automation off says so instead of repeating the error.
  if (run.status === "failed" && run.failureReport === "disabled")
    return disabledReasonText("consecutive-failures");
  if (run.status === "failed") return firstLine(run.error) ?? lastLine(run.output);
  return lastLine(run.output);
}

function lastLine(text: string): string | undefined {
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line) return line;
  }
  return undefined;
}

/** Newest first; an item without a timestamp keeps the order it was handed in. */
function byRecency(left: InboxItem, right: InboxItem): number {
  if (left.at === undefined || right.at === undefined) return 0;
  return right.at - left.at;
}

/** A path as a group key: two ways of writing one directory ("/work/app", "/work/app/") are one project. */
function projectKeyOf(path: string): string {
  return path.replace(/\/+$/u, "") || path;
}

/**
 * Splits a section's rows by project. Rows arrive newest first, so the groups come out ordered by
 * their newest row, and each group keeps that order. The project is its root path, not its name:
 * two checkouts both called "app" are two groups (each shows its name, and the path as a tooltip).
 */
export function groupByProject(items: readonly InboxItem[]): InboxGroup[] {
  const groups = new Map<string, InboxGroup>();
  for (const item of items) {
    const path = projectKeyOf(item.projectPath);
    const group = groups.get(path);
    if (group) group.items.push(item);
    else groups.set(path, { path, project: item.project, items: [item] });
  }
  return [...groups.values()];
}

export interface FoldedList<T> {
  shown: T[];
  /** How many rows the fold keeps out of sight; 0 once expanded or when nothing exceeds the limit. */
  hidden: number;
}

/** The first `limit` entries, or all of them once `expanded`. */
export function foldList<T>(
  list: readonly T[],
  limit: number,
  expanded: boolean,
): FoldedList<T> {
  if (expanded || list.length <= limit) return { shown: [...list], hidden: 0 };
  return { shown: list.slice(0, limit), hidden: list.length - limit };
}

export function buildInbox(input: InboxInput): InboxSection[] {
  const projectOf = new Map<string, { name: string; root: string }>();
  for (const project of input.projects)
    for (const session of project.sessions)
      projectOf.set(session.id, { name: project.name, root: project.root });

  const items: InboxItem[] = [];
  for (const session of input.sessions) {
    const section = inboxSectionOf(session);
    if (!section) continue;
    const at = session.updatedAtMs;
    const known = projectOf.get(session.id);
    const projectPath = known?.root ?? projectPathOf(session);
    items.push({
      kind: "session",
      key: `session:${session.id}`,
      section,
      session,
      title: session.title,
      project: known?.name ?? projectNameOf(projectPath),
      projectPath,
      preview: lastReplyLine(input.transcripts?.[session.id]),
      at: typeof at === "number" && Number.isFinite(at) ? at : undefined,
    });
  }

  const automations = new Map(
    (input.automations ?? []).map((automation) => [automation.id, automation]),
  );
  for (const run of input.runs ?? []) {
    if (run.status !== "completed" && run.status !== "failed") continue;
    // Failures after the first one stay in the run history (fatigue rule).
    if (!reachesInbox(run)) continue;
    // A run of a deleted automation has nothing left to act on.
    const automation = automations.get(run.automationId);
    if (!automation) continue;
    const finished = Date.parse(run.finishedAt ?? "");
    if (!Number.isFinite(finished)) continue;
    if (input.now - finished > AUTOMATION_RUN_WINDOW_MS) continue;
    items.push({
      kind: "automation-run",
      key: `automation-run:${run.id}`,
      section: run.status,
      run,
      title: automation.name,
      project: directoryName(automation.workspace),
      projectPath: automation.workspace,
      preview: runPreview(run),
      at: finished,
    });
  }

  return INBOX_SECTION_ORDER.map((id) => {
    const sectionItems = items
      .filter((item) => item.section === id)
      .sort(byRecency);
    return { id, items: sectionItems, groups: groupByProject(sectionItems) };
  }).filter((section) => section.items.length > 0);
}

/** "now", "8m", "2h", "3d": the rail's label, measured at render time. */
export function elapsedLabel(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}
