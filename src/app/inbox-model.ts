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

export type InboxSectionId = "waiting" | "failed" | "completed" | "working";

export const INBOX_SECTION_ORDER: readonly InboxSectionId[] = [
  "waiting",
  "failed",
  "completed",
  "working",
];

export const AUTOMATION_RUN_WINDOW_MS = 24 * 60 * 60 * 1000;

interface InboxItemBase {
  key: string;
  section: InboxSectionId;
  title: string;
  project: string;
  projectPath: string;
  preview?: string;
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

export interface InboxGroup {
  path: string;
  project: string;
  items: InboxItem[];
}

export interface InboxSection {
  id: InboxSectionId;
  items: InboxItem[];
  groups: InboxGroup[];
}

export const INBOX_GROUP_ROWS_SHOWN = 3;
export const INBOX_SECTION_GROUPS_SHOWN = 3;

export interface InboxInput {
  sessions: readonly AgentSession[];
  projects: readonly ProjectGroup[];
  transcripts?: Readonly<Record<string, readonly TranscriptItem[] | undefined>>;
  automations?: readonly Automation[];
  runs?: readonly AutomationRun[];
  now: number;
}

export function inboxSectionOf(
  session: Pick<AgentSession, "status" | "phase" | "unread">,
): InboxSectionId | null {
  const group = sessionAttentionGroup(session);
  if (group === "needs-input")
    return session.status === "failed" ? "failed" : "waiting";
  if (group === "working") return "working";
  return session.unread ? "completed" : null;
}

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

function byRecency(left: InboxItem, right: InboxItem): number {
  if (left.at === undefined || right.at === undefined) return 0;
  return right.at - left.at;
}

function projectKeyOf(path: string): string {
  return path.replace(/\/+$/u, "") || path;
}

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
  hidden: number;
}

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
    if (!reachesInbox(run)) continue;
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

export function elapsedLabel(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}
