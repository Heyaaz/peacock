import { describe, expect, it } from "vitest";
import type { AgentSession } from "../backend/types";
import { sessionListModel, type SessionProjectRef } from "./sidebar-model";

function session(overrides: Partial<AgentSession> & { id: string }): AgentSession {
  return {
    title: overrides.id,
    subtitle: "",
    workspace: "/tmp/project",
    runtime: "herdr",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 100,
    pinned: false,
    unread: false,
    accent: "#ffffff",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

type Model = ReturnType<typeof sessionListModel>;

const rowsOf = (model: Model) =>
  model.groups.flatMap((group) => group.rows.map((row) => [row.session.id, row.depth] as const));

const links = (entries: Record<string, string>) => new Map(Object.entries(entries));

const byWorkspace = (current: AgentSession): SessionProjectRef => {
  const id = current.worktree?.managed ? current.worktree.sourceWorkspace : current.workspace;
  return { id, name: id.split("/").at(-1)!, kind: "project" };
};

const blockOf = (model: Model, id: string) =>
  model.groups.find((group) => group.rows.some((row) => row.session.id === id));

describe("a worker under its conductor", () => {
  it("sits right below the idle conductor even while it is the one working", () => {
    const model = sessionListModel(
      [
        session({ id: "worker", status: "running", updatedAtMs: 300 }),
        session({ id: "other", status: "running", updatedAtMs: 200 }),
        session({ id: "conductor" }),
      ],
      { conductorOf: links({ worker: "conductor" }) },
    );
    expect(rowsOf(model)).toEqual([
      ["conductor", 0],
      ["worker", 1],
      ["other", 0],
    ]);
    expect(model.shortcuts.map((current) => current.id)).toEqual(["conductor", "other"]);
  });

  it("hands the rows the listed sessions themselves", () => {
    const worker = session({ id: "worker" });
    const model = sessionListModel([session({ id: "conductor" }), worker], {
      conductorOf: links({ worker: "conductor" }),
    });
    expect(model.groups[0]!.rows[1]!.session).toBe(worker);
  });

  it("stays where it always was when the conductor is not in the list", () => {
    const model = sessionListModel([session({ id: "worker" })], {
      conductorOf: links({ worker: "gone" }),
    });
    expect(rowsOf(model)).toEqual([["worker", 0]]);
  });

  it("follows a pinned conductor into the pinned rows", () => {
    const model = sessionListModel(
      [session({ id: "conductor", pinned: true }), session({ id: "worker" })],
      { conductorOf: links({ worker: "conductor" }) },
    );
    expect(model.pinned.map((row) => [row.session.id, row.depth])).toEqual([
      ["conductor", 0],
      ["worker", 1],
    ]);
    expect(rowsOf(model)).toEqual([]);
  });

  it("keeps its own pin when the conductor is not pinned", () => {
    const model = sessionListModel(
      [session({ id: "conductor" }), session({ id: "worker", pinned: true })],
      { conductorOf: links({ worker: "conductor" }) },
    );
    expect(model.pinned.map((row) => [row.session.id, row.depth])).toEqual([["worker", 0]]);
    expect(rowsOf(model)).toEqual([["conductor", 0]]);
    expect(model.groups[0]!.rows[0]!.familyHead).toBe(false);
  });

  it("is grouped with the conductor's project when its worktree belongs to it", () => {
    const worker = session({
      id: "worker",
      workspace: "/copies/repo-a",
      worktree: { sourceWorkspace: "/work/repo", path: "/copies/repo-a", branch: "a", managed: true },
    });
    const model = sessionListModel([session({ id: "conductor", workspace: "/work/repo" }), worker], {
      conductorOf: links({ worker: "conductor" }),
      projectOf: byWorkspace,
    });
    expect(rowsOf(model)).toEqual([
      ["conductor", 0],
      ["worker", 1],
    ]);
  });

  it("stays in its own project when it works somewhere else", () => {
    const model = sessionListModel(
      [session({ id: "conductor", workspace: "/work/repo" }), session({ id: "worker", workspace: "/work/elsewhere" })],
      { conductorOf: links({ worker: "conductor" }), projectOf: byWorkspace },
    );
    expect(blockOf(model, "worker")!.label).toBe("elsewhere");
    expect(rowsOf(model)).toEqual([
      ["worker", 0],
      ["conductor", 0],
    ]);
  });

  it("comes back to its own place when the conductor falls beyond the shown rows", () => {
    const busy = [1, 2, 3, 4, 5].map((n) => session({ id: `busy-${n}`, status: "running", updatedAtMs: 1_000 + n }));
    const model = sessionListModel(
      [...busy, session({ id: "conductor", status: "running", updatedAtMs: 400 }), session({ id: "worker", updatedAtMs: 500 })],
      { conductorOf: links({ worker: "conductor" }) },
    );
    expect(rowsOf(model).filter(([id]) => id === "worker")).toEqual([["worker", 0]]);
    expect(rowsOf(model).some(([id]) => id === "conductor")).toBe(false);
    const opened = sessionListModel(
      [...busy, session({ id: "conductor", status: "running", updatedAtMs: 400 }), session({ id: "worker", updatedAtMs: 500 })],
      { conductorOf: links({ worker: "conductor" }), expanded: new Set(["working"]) },
    );
    expect(opened.shortcuts.map((current) => current.id)).toEqual(model.shortcuts.map((current) => current.id));
    expect(rowsOf(opened).filter(([id]) => id === "worker")).toHaveLength(1);
  });

  it("gathers the worker under its conductor once 더 보기 brings the conductor into view", () => {
    const busy = [1, 2, 3, 4, 5].map((n) => session({ id: `busy-${n}`, status: "running", updatedAtMs: 1_000 + n }));
    const listed = [
      ...busy,
      session({ id: "conductor", status: "running", updatedAtMs: 400 }),
      session({ id: "worker", updatedAtMs: 500 }),
    ];
    const conductorOf = links({ worker: "conductor" });
    const folded = sessionListModel(listed, { conductorOf });
    const opened = sessionListModel(listed, { conductorOf, expanded: new Set(["working"]) });
    expect(rowsOf(opened)).toEqual([
      ["busy-5", 0],
      ["busy-4", 0],
      ["busy-3", 0],
      ["busy-2", 0],
      ["busy-1", 0],
      ["conductor", 0],
      ["worker", 1],
    ]);
    expect(opened.groups.map((group) => group.id)).toEqual(["working"]);
    expect(opened.groups[0]!.overflow).toBe(1);
    expect(opened.shortcuts).toEqual(folded.shortcuts);
  });

  it("loses and repeats nothing, and keeps the shortcuts, however the groups are opened", () => {
    const listed = [
      ...[1, 2, 3, 4, 5].map((n) => session({ id: `busy-${n}`, status: "running", updatedAtMs: 1_000 + n })),
      ...[1, 2, 3, 4, 5].map((n) => session({ id: `done-${n}`, updatedAtMs: 900 + n })),
      session({ id: "conductor", updatedAtMs: 100 }),
      session({ id: "worker", updatedAtMs: 200 }),
      session({ id: "runner", status: "running", updatedAtMs: 50 }),
    ];
    const conductorOf = links({ worker: "conductor", runner: "conductor" });
    const folded = sessionListModel(listed, { conductorOf });
    for (const opened of [[], ["working"], ["completed"], ["working", "completed"]]) {
      const model = sessionListModel(listed, { conductorOf, expanded: new Set(opened) });
      const shown = rowsOf(model).map(([id]) => id);
      const folds = model.groups.filter((group) => !opened.includes(group.id)).map((group) => group.overflow);
      expect(new Set(shown).size).toBe(shown.length);
      expect(folds.reduce((sum, count) => sum + count, shown.length)).toBe(listed.length);
      expect(model.shortcuts).toEqual(folded.shortcuts);
    }
    const all = sessionListModel(listed, { conductorOf, expanded: new Set(["working", "completed"]) });
    const rows = rowsOf(all);
    const at = rows.findIndex(([id]) => id === "conductor");
    expect(rows.slice(at, at + 3)).toEqual([
      ["conductor", 0],
      ["worker", 1],
      ["runner", 1],
    ]);
  });

  it("ends the branch on the last nested row only, folded or not", () => {
    const listed = [
      session({ id: "conductor", updatedAtMs: 500 }),
      session({ id: "first", status: "waiting", updatedAtMs: 400 }),
      session({ id: "second", updatedAtMs: 300 }),
      session({ id: "forked", parentId: "second", updatedAtMs: 200 }),
      session({ id: "alone", updatedAtMs: 100 }),
    ];
    const conductorOf = links({ first: "conductor", second: "conductor" });
    const ends = (model: Model) =>
      model.groups.flatMap((group) => group.rows).map((row) => [row.session.id, row.depth, row.branchEnd === true]);
    expect(ends(sessionListModel(listed, { conductorOf }))).toEqual([
      ["conductor", 0, false],
      ["first", 1, false],
      ["second", 1, false],
      ["forked", 2, true],
      ["alone", 0, false],
    ]);
    expect(ends(sessionListModel(listed, { conductorOf, collapsedFamilies: new Set(["conductor"]) }))).toEqual([
      ["conductor", 0, false],
      ["first", 1, true],
      ["alone", 0, false],
    ]);
  });

  it("ranks the conductor by what its worker did last", () => {
    const model = sessionListModel(
      [
        session({ id: "conductor", updatedAtMs: 100 }),
        session({ id: "middle", updatedAtMs: 500 }),
        session({ id: "worker", updatedAtMs: 900 }),
      ],
      { conductorOf: links({ worker: "conductor" }) },
    );
    expect(rowsOf(model).map(([id]) => id)).toEqual(["conductor", "worker", "middle"]);
  });

  it("keeps a worker that asks for approval on screen when the conductor's rows are folded", () => {
    const model = sessionListModel(
      [
        session({ id: "conductor" }),
        session({ id: "asking", status: "waiting" }),
        session({ id: "quiet" }),
      ],
      { conductorOf: links({ asking: "conductor", quiet: "conductor" }), collapsedFamilies: new Set(["conductor"]) },
    );
    expect(rowsOf(model)).toEqual([
      ["conductor", 0],
      ["asking", 1],
    ]);
    expect(model.groups[0]!.rows[0]).toMatchObject({ hidden: 1, workerFamily: true });
  });

  it("never loses a worker, whatever the grouping", () => {
    const listed = [
      session({ id: "conductor", workspace: "/work/repo" }),
      session({ id: "worker", workspace: "/work/elsewhere", status: "waiting" }),
      session({ id: "beside", workspace: "/work/repo" }),
    ];
    const conductorOf = links({ worker: "conductor", beside: "conductor" });
    for (const projectOf of [undefined, byWorkspace]) {
      const model = sessionListModel(listed, { conductorOf, ...(projectOf ? { projectOf } : {}) });
      expect(rowsOf(model).map(([id]) => id).sort()).toEqual(["beside", "conductor", "worker"]);
    }
  });
});

describe("finished workers in an open family", () => {
  const listed = [
    session({ id: "conductor" }),
    session({ id: "resting" }),
    session({ id: "active", status: "running" }),
    session({ id: "asking", status: "waiting" }),
    session({ id: "broken", status: "failed" }),
    session({ id: "reading" }),
    session({ id: "unmerged" }),
  ];
  const ids = ["resting", "active", "asking", "broken", "reading", "unmerged"];
  const options = {
    conductorOf: new Map(ids.map((id) => [id, "conductor"])),
    restingWorkers: new Set(["resting", "active", "asking", "broken", "reading"]),
    selectedId: "reading",
  };
  const shown = (model: Model) => rowsOf(model).map(([id]) => id).sort();

  it("folds only the resting ones away", () => {
    const model = sessionListModel(listed, options);
    expect(shown(model)).toEqual(["active", "asking", "broken", "conductor", "reading", "unmerged"]);
    expect(model.groups[0]!.rows[0]).toMatchObject({ hidden: 1, familyHead: true });
  });

  it("shows them all once the conductor's family is revealed", () => {
    const model = sessionListModel(listed, { ...options, revealedFamilies: new Set(["conductor"]) });
    expect(shown(model)).toEqual(["conductor", ...ids].sort());
    expect(model.groups[0]!.rows[0]!.hidden).toBe(0);
  });

  it("leaves forks that are not delegations alone", () => {
    const model = sessionListModel(
      [session({ id: "parent" }), session({ id: "fork", parentId: "parent" })],
      { restingWorkers: new Set(["fork"]) },
    );
    expect(shown(model)).toEqual(["fork", "parent"]);
  });

  it("keeps a resting worker whose own fork is still listed", () => {
    const model = sessionListModel(
      [session({ id: "conductor" }), session({ id: "resting" }), session({ id: "fork", parentId: "resting" })],
      { conductorOf: links({ resting: "conductor" }), restingWorkers: new Set(["resting"]) },
    );
    expect(shown(model)).toEqual(["conductor", "fork", "resting"]);
  });
});
