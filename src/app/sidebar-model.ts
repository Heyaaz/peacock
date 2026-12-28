import type { AgentSession } from "../backend/types";
import { sessionAttentionGroup } from "../../shared/desktop-integration";
import { attemptSessionId, type ParallelGroup } from "../../shared/parallel-run";

export type SessionGroupId = "needs-input" | "working" | "completed";

export const SESSION_GROUP_ORDER: readonly SessionGroupId[] = [
  "needs-input",
  "working",
  "completed",
];

export const SESSION_GROUP_LABELS: Record<SessionGroupId, string> = {
  "needs-input": "입력 필요",
  working: "작업 중",
  completed: "완료",
};

export const SESSION_GROUP_LIMIT = 5;

export const SESSION_SHORTCUT_LIMIT = 9;

const FAMILY_DEPTH_LIMIT = 32;

export function sessionGroupOf(
  session: Pick<AgentSession, "status" | "phase">,
): SessionGroupId {
  return sessionAttentionGroup(session);
}

export function needsStatusCheck(session: Pick<AgentSession, "status" | "terminalStartup">): boolean {
  return session.status === "unknown" && session.terminalStartup !== "starting";
}

export function byRecency(left: AgentSession, right: AgentSession): number {
  const one = left.updatedAtMs;
  const other = right.updatedAtMs;
  if (
    typeof one !== "number" ||
    !Number.isFinite(one) ||
    typeof other !== "number" ||
    !Number.isFinite(other)
  )
    return 0;
  return other - one;
}

export interface SessionFamilySummary {
  failed: number;
  unread: number;
  working: number;
}

export interface SessionRowNode {
  session: AgentSession;
  depth: number;
  familyHead: boolean;
  hidden: number;
  hiddenSummary: SessionFamilySummary | null;
  parallelGroup?: ParallelGroup;
  workerFamily?: boolean;
  branchEnd?: boolean;
}

export type SessionGrouping = "status" | "project" | "machine";

export const LOCAL_MACHINE_SECTION_ID = "local:this-mac";

export type SessionSectionKind = "local-machine" | "project" | "remote-machine";

export interface SessionProjectRef {
  id: string;
  name: string;
  kind?: SessionSectionKind;
  machineId?: string;
}

export interface SessionGroupBlock {
  id: string;
  label: string;
  rows: SessionRowNode[];
  overflow: number;
  project?: {
    collapsed: boolean;
    working: number;
    kind?: SessionSectionKind;
    machineId?: string;
  };
}

export interface SessionListModel {
  pinned: SessionRowNode[];
  groups: SessionGroupBlock[];
  shortcuts: AgentSession[];
}

export interface SessionListOptions {
  expanded?: ReadonlySet<string>;
  collapsedFamilies?: ReadonlySet<string>;
  limit?: number;
  selectedId?: string | null;
  parallelGroups?: readonly ParallelGroup[];
  projectOf?: (session: AgentSession) => SessionProjectRef | undefined;
  collapsedProjects?: ReadonlySet<string>;
  conductorOf?: ReadonlyMap<string, string>;
  restingWorkers?: ReadonlySet<string>;
  revealedFamilies?: ReadonlySet<string>;
}

export function projectSectionId(projectId: string): string {
  return `project:${projectId}`;
}

const PARALLEL_HEAD_PREFIX = "parallel-group:";

export function parallelHeadId(groupId: string): string {
  return `${PARALLEL_HEAD_PREFIX}${groupId}`;
}

export function parallelGroupIdOf(rowId: string): string | undefined {
  return rowId.startsWith(PARALLEL_HEAD_PREFIX)
    ? rowId.slice(PARALLEL_HEAD_PREFIX.length)
    : undefined;
}

function withParallelHeads(
  sessions: readonly AgentSession[],
  groups: readonly ParallelGroup[],
): { rows: readonly AgentSession[]; heads: ReadonlyMap<string, ParallelGroup> } {
  const heads = new Map<string, ParallelGroup>();
  if (groups.length === 0) return { rows: sessions, heads };
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const headOf = new Map<string, string>();
  const headRows: AgentSession[] = [];
  for (const group of groups) {
    const members = group.attempts.flatMap((attempt) => {
      const sessionId = attemptSessionId(attempt);
      const session = sessionId ? byId.get(sessionId) : undefined;
      return session ? [session] : [];
    });
    const ownsLeftovers =
      group.attempts.every((attempt) => !attemptSessionId(attempt)) &&
      group.attempts.some((attempt) => attempt.state.kind !== "removed");
    if (members.length === 0 && !ownsLeftovers) continue;
    const id = parallelHeadId(group.id);
    heads.set(id, group);
    for (const member of members) headOf.set(member.id, id);
    const newest = [...members].sort(byRecency)[0];
    headRows.push({
      id,
      title: group.title,
      subtitle: newest?.subtitle ?? group.workspace.split("/").filter(Boolean).at(-1) ?? "",
      workspace: group.workspace,
      runtime: "gjc",
      agentKind: "gjc",
      status: "idle",
      updatedAt: newest?.updatedAt ?? "",
      updatedAtMs: Math.max(
        group.createdAt,
        ...members.map((member) => member.updatedAtMs ?? 0),
      ),
      pinned: false,
      unread: false,
      accent: newest?.accent ?? "#ff8a34",
      ownership: "gajae",
      attachment: "attached",
    });
  }
  const rows = sessions.map((session) => {
    const head = headOf.get(session.id);
    return head ? { ...session, parentId: head } : session;
  });
  return { rows: [...headRows, ...rows], heads };
}

interface FamilyLayout {
  members: Map<string, AgentSession[]>;
  headOf: Map<string, string>;
  parentOf: Map<string, string>;
  childrenOf: Map<string, AgentSession[]>;
}

function descendantsOf(
  childrenOf: ReadonlyMap<string, readonly AgentSession[]>,
  head: string,
): AgentSession[] {
  const ordered: AgentSession[] = [];
  const visited = new Set([head]);
  const walk = (parent: string): void => {
    for (const child of childrenOf.get(parent) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      ordered.push(child);
      walk(child.id);
    }
  };
  walk(head);
  return ordered;
}

function familyLayout(rows: readonly AgentSession[]): FamilyLayout {
  const byId = new Map(rows.map((session) => [session.id, session]));
  const parentOf = new Map<string, string>();
  for (const session of rows) {
    const parentId = session.parentId;
    if (!parentId || parentId === session.id || !byId.has(parentId)) continue;
    parentOf.set(session.id, parentId);
  }
  const headOf = new Map<string, string>();
  for (const id of parentOf.keys()) {
    let head = id;
    let cyclic = false;
    const seen = new Set([id]);
    for (let step = 0; step < FAMILY_DEPTH_LIMIT; step += 1) {
      const parent = parentOf.get(head);
      if (!parent) break;
      if (seen.has(parent)) {
        cyclic = true;
        break;
      }
      seen.add(parent);
      head = parent;
    }
    if (!cyclic && head !== id) headOf.set(id, head);
  }
  const childrenOf = new Map<string, AgentSession[]>();
  for (const [id, parent] of parentOf) {
    const session = byId.get(id);
    if (session)
      childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), session]);
  }
  for (const children of childrenOf.values()) children.sort(byRecency);
  const members = new Map<string, AgentSession[]>();
  for (const head of headOf.values()) {
    if (members.has(head)) continue;
    members.set(head, descendantsOf(childrenOf, head));
  }
  return { childrenOf, headOf, members, parentOf };
}

function depthOf(
  session: AgentSession,
  head: string,
  rows: ReadonlyMap<string, AgentSession>,
): number {
  let depth = 1;
  let cursor = session;
  const seen = new Set([session.id]);
  while (cursor.parentId && cursor.parentId !== head) {
    const parent = rows.get(cursor.parentId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    cursor = parent;
    depth += 1;
  }
  return depth;
}

function summarize(members: readonly AgentSession[]): SessionFamilySummary {
  return {
    failed: members.filter((session) => session.status === "failed").length,
    unread: members.filter((session) => session.unread).length,
    working: members.filter((session) => sessionGroupOf(session) === "working")
      .length,
  };
}

function workerLinks(
  listed: readonly AgentSession[],
  { conductorOf, projectOf }: SessionListOptions,
): Map<string, string> {
  const links = new Map<string, string>();
  if (!conductorOf || conductorOf.size === 0) return links;
  const byId = new Map(listed.map((session) => [session.id, session]));
  const placeOf = (session: AgentSession): string => projectOf?.(session)?.id ?? session.workspace;
  for (const session of listed) {
    const conductorId = conductorOf.get(session.id);
    if (conductorId === undefined || conductorId === session.id) continue;
    if (session.parentId && byId.has(session.parentId)) continue;
    const conductor = byId.get(conductorId);
    if (!conductor) continue;
    if (projectOf && !conductor.pinned && placeOf(session) !== placeOf(conductor)) continue;
    links.set(session.id, conductorId);
  }
  return links;
}

function settledLinks(
  listed: readonly AgentSession[],
  view: SessionListOptions,
): Map<string, string> {
  const links = workerLinks(listed, view);
  while (links.size > 0) {
    const model = buildListModel(listed, view, links);
    const shown = new Set(
      [...model.pinned, ...model.groups.flatMap((group) => group.rows)].map((node) => node.session.id),
    );
    const stranded = [...links].filter(([, conductorId]) => !shown.has(conductorId));
    if (stranded.length === 0) break;
    for (const [workerId] of stranded) links.delete(workerId);
  }
  return links;
}

export function sessionListModel(
  listed: readonly AgentSession[],
  options: SessionListOptions = {},
): SessionListModel {
  const resting = { ...options, expanded: undefined, collapsedFamilies: undefined, selectedId: undefined };
  const restingLinks = settledLinks(listed, resting);
  if (!options.expanded?.size || !options.conductorOf?.size) return buildListModel(listed, options, restingLinks);
  return {
    ...buildListModel(listed, options, settledLinks(listed, { ...resting, expanded: options.expanded })),
    shortcuts: buildListModel(listed, resting, restingLinks).shortcuts,
  };
}

function buildListModel(
  listed: readonly AgentSession[],
  {
    expanded,
    collapsedFamilies,
    limit = SESSION_GROUP_LIMIT,
    selectedId,
    parallelGroups = [],
    projectOf,
    collapsedProjects,
    restingWorkers,
    revealedFamilies,
  }: SessionListOptions,
  links: ReadonlyMap<string, string>,
): SessionListModel {
  const { rows: headed, heads: parallelHeads } = withParallelHeads(
    listed,
    parallelGroups,
  );
  const sessions = links.size === 0
    ? headed
    : headed.map((session) => {
        const conductorId = links.get(session.id);
        return conductorId === undefined ? session : { ...session, parentId: conductorId };
      });
  const headedById = new Map(headed.map((session) => [session.id, session]));
  const pinnedSessions = sessions
    .filter((session) => session.pinned)
    .slice()
    .sort(byRecency);
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const { childrenOf, headOf, members, parentOf } = familyLayout(sessions);
  const pinnedFamilies = new Map<string, AgentSession[]>();
  for (const session of pinnedSessions) {
    if (!headOf.has(session.id) && !members.has(session.id)) continue;
    const family = descendantsOf(childrenOf, session.id);
    if (family.length > 0) pinnedFamilies.set(session.id, family);
  }
  const pinnedBranchOf = (sessionId: string): string | null => {
    let branch = pinnedFamilies.has(sessionId) ? sessionId : null;
    let cursor = sessionId;
    const seen = new Set([sessionId]);
    for (let step = 0; step < FAMILY_DEPTH_LIMIT; step += 1) {
      const parent = parentOf.get(cursor);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      if (pinnedFamilies.has(parent)) branch = parent;
      cursor = parent;
    }
    return branch;
  };
  const claimedByPinnedBranch = (sessionId: string): boolean => {
    const branch = pinnedBranchOf(sessionId);
    return branch !== null && branch !== sessionId;
  };
  const restingIn = (
    root: AgentSession,
    family: readonly AgentSession[],
  ): ReadonlySet<string> => {
    const resting = new Set<string>();
    if (!restingWorkers?.size || revealedFamilies?.has(root.id)) return resting;
    for (const member of family) {
      if (
        links.has(member.id) &&
        restingWorkers.has(member.id) &&
        member.id !== selectedId &&
        member.status !== "failed" &&
        sessionGroupOf(member) !== "working" &&
        member.status !== "waiting" &&
        !member.pinned
      )
        resting.add(member.id);
    }
    for (const member of family) {
      if (resting.has(member.id)) continue;
      const seen = new Set([member.id]);
      let parent = parentOf.get(member.id);
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        resting.delete(parent);
        parent = parentOf.get(parent);
      }
    }
    return resting;
  };
  const familyNodes = (
    root: AgentSession,
    family: readonly AgentSession[],
  ): SessionRowNode[] => {
    const open = !collapsedFamilies?.has(root.id);
    const kept = family.filter(
      (member) => member.id === selectedId || member.status === "waiting",
    );
    const resting = open ? restingIn(root, family) : undefined;
    const visible = resting ? family.filter((member) => !resting.has(member.id)) : kept;
    const hidden = family.filter((member) => !visible.includes(member));
    const parallelGroup = parallelHeads.get(root.id);
    const workerFamily = family.length > 0 && family.every((member) => links.has(member.id));
    const listedSession = (session: AgentSession): AgentSession =>
      links.has(session.id) ? headedById.get(session.id)! : session;
    const nodes: SessionRowNode[] = [
      {
        session: listedSession(root),
        depth: 0,
        familyHead: family.length > 0,
        hidden: hidden.length,
        hiddenSummary: hidden.length > 0 ? summarize(hidden) : null,
        ...(parallelGroup ? { parallelGroup } : {}),
        ...(workerFamily ? { workerFamily } : {}),
      },
    ];
    for (const [index, member] of visible.entries())
      nodes.push({
        session: listedSession(member),
        depth: depthOf(member, root.id, byId),
        familyHead: false,
        hidden: 0,
        hiddenSummary: null,
        ...(index === visible.length - 1 ? { branchEnd: true } : {}),
      });
    return nodes;
  };

  const pinned: SessionRowNode[] = [];
  const shortcuts: AgentSession[] = [];
  for (const session of pinnedSessions) {
    if (claimedByPinnedBranch(session.id)) continue;
    shortcuts.push(session);
    pinned.push(...familyNodes(session, pinnedFamilies.get(session.id) ?? []));
  }

  const familyGroup = new Map<string, SessionGroupId>();
  for (const [head, family] of members) {
    const headSession = byId.get(head);
    if (!headSession) continue;
    familyGroup.set(
      head,
      [
        headSession,
        ...family.filter(
          (session) => !session.pinned && !claimedByPinnedBranch(session.id),
        ),
      ]
        .map(sessionGroupOf)
        .reduce((best, group) =>
          SESSION_GROUP_ORDER.indexOf(group) < SESSION_GROUP_ORDER.indexOf(best)
            ? group
            : best,
        ),
    );
  }
  const groupOf = (session: AgentSession): SessionGroupId => {
    const head = headOf.get(session.id) ?? session.id;
    return familyGroup.get(head) ?? sessionGroupOf(session);
  };

  const familyOf = (root: AgentSession): AgentSession[] =>
    (members.get(root.id) ?? []).filter(
      (member) => !member.pinned && !claimedByPinnedBranch(member.id),
    );
  const activity = (root: AgentSession): AgentSession => {
    const times = familyOf(root)
      .filter((member) => links.has(member.id))
      .map((member) => member.updatedAtMs ?? 0);
    return times.length === 0
      ? root
      : { ...root, updatedAtMs: Math.max(root.updatedAtMs ?? 0, ...times) };
  };
  const byActivity = (left: AgentSession, right: AgentSession): number =>
    byRecency(activity(left), activity(right));
  const groups: SessionGroupBlock[] = [];
  const pushBlock = (
    id: string,
    label: string,
    roots: readonly AgentSession[],
    project?: SessionGroupBlock["project"],
  ): void => {
    if (project?.collapsed) {
      groups.push({ id, label, rows: [], overflow: 0, project });
      return;
    }
    const capped = roots.slice(0, limit);
    shortcuts.push(...capped);
    const opened = expanded?.has(id) ?? false;
    const kept =
      opened || !selectedId
        ? []
        : roots
            .slice(limit)
            .filter(
              (root) =>
                root.id === selectedId ||
                familyOf(root).some((member) => member.id === selectedId),
            );
    const shown = opened ? roots : [...capped, ...kept];
    const nodes: SessionRowNode[] = [];
    for (const root of shown) nodes.push(...familyNodes(root, familyOf(root)));
    groups.push({
      id,
      label,
      rows: nodes,
      overflow: opened
        ? Math.max(0, roots.length - limit)
        : roots.length - shown.length,
      ...(project ? { project } : {}),
    });
  };
  const unpinnedRoots = sessions.filter(
    (session) =>
      !session.pinned &&
      !claimedByPinnedBranch(session.id) &&
      !headOf.has(session.id),
  );
  const rootsIn = (id: SessionGroupId): AgentSession[] =>
    unpinnedRoots.filter((session) => groupOf(session) === id).sort(byActivity);

  if (!projectOf) {
    for (const id of SESSION_GROUP_ORDER) {
      const roots = rootsIn(id);
      if (roots.length > 0) pushBlock(id, SESSION_GROUP_LABELS[id], roots);
    }
  } else {
    const waiting = rootsIn("needs-input");
    if (waiting.length > 0)
      pushBlock("needs-input", SESSION_GROUP_LABELS["needs-input"], waiting);
    const projectOfFamily = (root: AgentSession): SessionProjectRef =>
      projectOf(root) ??
      familyOf(root).map(projectOf).find((ref) => ref !== undefined) ?? {
        id: root.workspace,
        name: root.workspace.split("/").filter(Boolean).at(-1) ?? root.workspace,
      };
    const byProject = new Map<string, { ref: SessionProjectRef; roots: AgentSession[] }>();
    for (const root of unpinnedRoots) {
      if (groupOf(root) === "needs-input") continue;
      const ref = projectOfFamily(root);
      const entry = byProject.get(ref.id) ?? { ref, roots: [] };
      entry.roots.push(root);
      byProject.set(ref.id, entry);
    }
    const sectionRank = (kind?: SessionSectionKind): number =>
      kind === "local-machine" ? 0 : kind === "remote-machine" ? 2 : 1;
    const sections = [...byProject.values()].sort(
      (left, right) =>
        sectionRank(left.ref.kind) - sectionRank(right.ref.kind) ||
        left.ref.name.localeCompare(right.ref.name) ||
        left.ref.id.localeCompare(right.ref.id),
    );
    for (const { ref, roots } of sections) {
      roots.sort(
        (left, right) =>
          SESSION_GROUP_ORDER.indexOf(groupOf(left)) -
            SESSION_GROUP_ORDER.indexOf(groupOf(right)) || byActivity(left, right),
      );
      pushBlock(projectSectionId(ref.id), ref.name, roots, {
        collapsed: collapsedProjects?.has(ref.id) ?? false,
        working: roots.filter((root) => groupOf(root) === "working").length,
        ...(ref.kind ? { kind: ref.kind } : {}),
        ...(ref.machineId ? { machineId: ref.machineId } : {}),
      });
    }
  }
  return {
    pinned,
    groups,
    shortcuts: shortcuts.slice(0, SESSION_SHORTCUT_LIMIT),
  };
}
