import { describe, expect, it } from "vitest";
import type { Automation, AutomationRun } from "../../shared/automation-ipc";
import { summarizeSessionAttention } from "../../shared/desktop-integration";
import type { AgentSession, TranscriptItem } from "../backend/types";
import {
  AUTOMATION_RUN_WINDOW_MS,
  buildInbox,
  elapsedLabel,
  foldList,
  groupByProject,
  lastReplyLine,
  type InboxItem,
  type InboxSection,
} from "./inbox-model";
import { buildProjectGroups } from "./project-model";
import { sessionGroupOf } from "./sidebar-model";

const NOW = Date.parse("2026-10-29T12:00:00Z");

function session(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: "session",
    title: "Session",
    subtitle: "",
    workspace: "/work/alpha",
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#ffffff",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  } as AgentSession;
}

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: "auto-1",
    name: "Nightly triage",
    prompt: "triage",
    workspace: "/work/beta",
    schedule: { kind: "daily", time: "09:00" },
    enabled: true,
    worktree: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    nextRunAt: null,
    ...overrides,
  };
}

function run(overrides: Partial<AutomationRun>): AutomationRun {
  return {
    id: "run-1",
    automationId: "auto-1",
    status: "completed",
    startedAt: "2026-10-29T10:00:00Z",
    finishedAt: "2026-10-29T10:05:00Z",
    exitCode: 0,
    output: "",
    error: "",
    ...overrides,
  };
}

function inbox(
  sessions: AgentSession[],
  extra: Partial<Parameters<typeof buildInbox>[0]> = {},
): InboxSection[] {
  return buildInbox({
    sessions,
    projects: buildProjectGroups(sessions, []),
    now: NOW,
    ...extra,
  });
}

/** Section id -> item keys, which is what the view renders in order. */
function layout(sections: InboxSection[]): Record<string, string[]> {
  return Object.fromEntries(
    sections.map((section) => [
      section.id,
      section.items.map((item) => item.key),
    ]),
  );
}

describe("buildInbox", () => {
  it("collects sessions from every project into one grouped list", () => {
    const sessions = [
      session({ id: "a-wait", status: "waiting", workspace: "/work/alpha" }),
      session({ id: "b-fail", status: "failed", workspace: "/work/beta" }),
      session({ id: "c-done", status: "idle", unread: true, workspace: "/work/gamma" }),
      session({ id: "a-run", status: "running", workspace: "/work/alpha" }),
      session({ id: "b-read", status: "idle", unread: false, workspace: "/work/beta" }),
    ];

    const sections = inbox(sessions);

    expect(layout(sections)).toEqual({
      waiting: ["session:a-wait"],
      failed: ["session:b-fail"],
      completed: ["session:c-done"],
      working: ["session:a-run"],
    });
    const projects = sections.flatMap((section) =>
      section.items.map((item) => item.project),
    );
    expect(projects).toEqual(["alpha", "beta", "gamma", "alpha"]);
  });

  it("leaves out a finished session the user already read", () => {
    expect(inbox([session({ id: "read", status: "idle", unread: false })])).toEqual(
      [],
    );
  });

  it("files a compacting session under 실행 중 even when it reports idle", () => {
    const sections = inbox([
      session({ id: "compact", status: "idle", phase: "compacting", unread: true }),
    ]);
    expect(layout(sections)).toEqual({ working: ["session:compact"] });
  });

  it("agrees with the rail group and the shared attention count", () => {
    const sessions = [
      session({ id: "1", status: "waiting" }),
      session({ id: "2", status: "failed", unread: true }),
      session({ id: "3", status: "idle", unread: true }),
      session({ id: "4", status: "idle" }),
      session({ id: "5", status: "running", unread: true }),
      session({ id: "6", status: "starting" }),
      session({ id: "7", status: "idle", phase: "compacting" }),
      session({ id: "8", status: "unknown", unread: true }),
    ];
    const sections = inbox(sessions);

    const railGroup = { waiting: "needs-input", failed: "needs-input", completed: "completed", working: "working" } as const;
    for (const section of sections)
      for (const item of section.items)
        if (item.kind === "session")
          expect(sessionGroupOf(item.session)).toBe(railGroup[section.id]);

    const attention = summarizeSessionAttention(sessions);
    const count = (id: string) =>
      sections.find((section) => section.id === id)?.items.length ?? 0;
    expect(count("waiting") + count("failed")).toBe(attention.needsInput);
    expect(count("completed")).toBe(attention.unreadCompleted);
    expect(count("working")).toBe(attention.working);
  });

  it("orders each section newest first and keeps untimed rows in place", () => {
    const sections = inbox([
      session({ id: "old", status: "waiting", updatedAtMs: NOW - 60_000 }),
      session({ id: "new", status: "waiting", updatedAtMs: NOW - 1_000 }),
    ]);
    expect(layout(sections).waiting).toEqual(["session:new", "session:old"]);

    const untimed = inbox([
      session({ id: "first", status: "waiting" }),
      session({ id: "second", status: "waiting" }),
    ]);
    expect(layout(untimed).waiting).toEqual(["session:first", "session:second"]);
  });

  it("previews the newest assistant reply from a transcript this window holds", () => {
    const transcript: TranscriptItem[] = [
      { id: "m1", kind: "message", sessionId: "done", role: "assistant", content: "older", createdAt: "" },
      { id: "u1", kind: "message", sessionId: "done", role: "user", content: "again", createdAt: "" },
      {
        id: "m2",
        kind: "message",
        sessionId: "done",
        role: "assistant",
        content: "\n## 테스트 통과\n\n세부 내용",
        createdAt: "",
      },
    ];
    const sections = inbox(
      [
        session({ id: "done", status: "idle", unread: true }),
        session({ id: "cold", status: "waiting" }),
      ],
      { transcripts: { done: transcript } },
    );
    const items = sections.flatMap((section) => section.items);
    expect(items.find((item) => item.key === "session:done")?.preview).toBe(
      "테스트 통과",
    );
    expect(items.find((item) => item.key === "session:cold")?.preview).toBe(
      undefined,
    );
  });

  it("adds finished automation runs from the last day to 실패 and 완료", () => {
    const sections = inbox([session({ id: "w", status: "waiting" })], {
      automations: [automation()],
      runs: [
        run({ id: "ok", status: "completed", output: "line one\nsummary line\n" }),
        run({ id: "bad", status: "failed", error: "gjc exited 1\nstack", finishedAt: "2026-10-29T11:00:00Z" }),
        run({ id: "live", status: "running", finishedAt: null }),
        run({ id: "skip", status: "skipped" }),
        run({
          id: "stale",
          status: "failed",
          finishedAt: new Date(NOW - AUTOMATION_RUN_WINDOW_MS - 1).toISOString(),
        }),
        run({ id: "orphan", automationId: "deleted", status: "failed" }),
      ],
    });

    expect(layout(sections)).toEqual({
      waiting: ["session:w"],
      failed: ["automation-run:bad"],
      completed: ["automation-run:ok"],
    });
    const items = sections.flatMap((section) => section.items);
    const failed = items.find((item) => item.key === "automation-run:bad");
    expect(failed).toMatchObject({
      kind: "automation-run",
      title: "Nightly triage",
      project: "beta",
      preview: "gjc exited 1",
    });
    expect(items.find((item) => item.key === "automation-run:ok")?.preview).toBe(
      "summary line",
    );
  });

  it("keeps only the first failure and the one that switched it off in the inbox", () => {
    const sections = inbox([], {
      automations: [automation()],
      runs: [
        run({ id: "first", status: "failed", failureReport: "first", error: "token expired", finishedAt: "2026-10-29T08:00:00Z" }),
        run({ id: "again", status: "failed", failureReport: "repeat", error: "token expired", finishedAt: "2026-10-29T09:00:00Z" }),
        run({ id: "last", status: "failed", failureReport: "disabled", error: "token expired", finishedAt: "2026-10-29T10:00:00Z" }),
        // Recorded before the rule: no report, still shown.
        run({ id: "legacy", status: "failed", error: "old", finishedAt: "2026-10-29T07:00:00Z" }),
        // The report only filters failures.
        run({ id: "fine", status: "completed", failureReport: "repeat", finishedAt: "2026-10-29T06:00:00Z" }),
      ],
    });

    expect(layout(sections)).toEqual({
      failed: ["automation-run:last", "automation-run:first", "automation-run:legacy"],
      completed: ["automation-run:fine"],
    });
    const items = sections.flatMap((section) => section.items);
    expect(items.find((item) => item.key === "automation-run:last")?.preview).toBe("10번 연속 실패해 껐습니다");
    expect(items.find((item) => item.key === "automation-run:first")?.preview).toBe("token expired");
  });

  it("puts sessions and runs that share a section in one recency order", () => {
    const sections = inbox(
      [
        session({ id: "s", status: "failed", updatedAtMs: Date.parse("2026-10-29T10:30:00Z") }),
      ],
      {
        automations: [automation()],
        runs: [run({ id: "r", status: "failed", finishedAt: "2026-10-29T11:00:00Z" })],
      },
    );
    expect(layout(sections).failed).toEqual(["automation-run:r", "session:s"]);
  });
});

describe("lastReplyLine", () => {
  it("skips code fences and empty replies", () => {
    expect(
      lastReplyLine([
        { id: "a", kind: "message", sessionId: "s", role: "assistant", content: "```ts\ncode", createdAt: "" },
        { id: "b", kind: "message", sessionId: "s", role: "assistant", content: "   ", createdAt: "" },
      ]),
    ).toBe("code");
    expect(lastReplyLine(undefined)).toBe(undefined);
  });
});

describe("elapsedLabel", () => {
  it("uses the rail's units", () => {
    expect(elapsedLabel(NOW - 30_000, NOW)).toBe("now");
    expect(elapsedLabel(NOW - 8 * 60_000, NOW)).toBe("8m");
    expect(elapsedLabel(NOW - 2 * 3_600_000, NOW)).toBe("2h");
    expect(elapsedLabel(NOW - 3 * 86_400_000, NOW)).toBe("3d");
  });
});

describe("groupByProject", () => {
  it("splits a section by project, newest project first, keeping each group's order", () => {
    const sections = inbox([
      session({ id: "a1", status: "waiting", workspace: "/work/alpha", updatedAtMs: NOW - 5_000 }),
      session({ id: "b1", status: "waiting", workspace: "/work/beta", updatedAtMs: NOW - 1_000 }),
      session({ id: "a2", status: "waiting", workspace: "/work/alpha", updatedAtMs: NOW - 2_000 }),
      session({ id: "b2", status: "waiting", workspace: "/work/beta", updatedAtMs: NOW - 9_000 }),
    ]);
    const waiting = sections.find((section) => section.id === "waiting")!;

    expect(
      waiting.groups.map((group) => [group.project, group.items.map((item) => item.key)]),
    ).toEqual([
      ["beta", ["session:b1", "session:b2"]],
      ["alpha", ["session:a2", "session:a1"]],
    ]);
  });

  it("covers every row of the section exactly once, so counts include folded rows", () => {
    const sessions = Array.from({ length: 11 }, (_, index) =>
      session({
        id: `s${index}`,
        status: index % 2 ? "failed" : "waiting",
        workspace: `/work/p${index % 4}`,
        updatedAtMs: NOW - index,
      }),
    );
    for (const section of inbox(sessions)) {
      const grouped = section.groups.flatMap((group) => group.items.map((item) => item.key));
      expect(grouped.sort()).toEqual(section.items.map((item) => item.key).sort());
    }
  });

  it("groups automation runs under their workspace name beside sessions", () => {
    const sections = inbox([session({ id: "s", status: "failed", workspace: "/work/beta" })], {
      automations: [automation()],
      runs: [run({ id: "r", status: "failed", finishedAt: "2026-10-29T11:00:00Z" })],
    });
    const failed = sections.find((section) => section.id === "failed")!;
    expect(failed.groups.map((group) => group.project)).toEqual(["beta"]);
    expect(failed.groups[0]!.items).toHaveLength(2);
  });

  it("keeps two projects that share a name apart, by their root path", () => {
    const sections = inbox([
      session({ id: "one", status: "waiting", workspace: "/work/client-a/app", updatedAtMs: NOW - 1_000 }),
      session({ id: "two", status: "waiting", workspace: "/work/client-b/app", updatedAtMs: NOW - 2_000 }),
      session({ id: "three", status: "waiting", workspace: "/work/client-a/app", updatedAtMs: NOW - 3_000 }),
    ]);
    const waiting = sections.find((section) => section.id === "waiting")!;
    // both are called "app", and are still two groups
    expect(waiting.groups.map((group) => [group.project, group.path, group.items.map((item) => item.key)])).toEqual([
      ["app", "/work/client-a/app", ["session:one", "session:three"]],
      ["app", "/work/client-b/app", ["session:two"]],
    ]);
    // the badge and the section header still count every row
    expect(waiting.items).toHaveLength(3);
  });

  it("groups a session and an automation run of the same folder together, whichever way the path is written", () => {
    const sections = inbox([session({ id: "s", status: "failed", workspace: "/work/beta" })], {
      automations: [automation({ workspace: "/work/beta/" })],
      runs: [run({ id: "r", status: "failed", finishedAt: "2026-10-29T11:00:00Z" })],
    });
    const failed = sections.find((section) => section.id === "failed")!;
    expect(failed.groups).toHaveLength(1);
    expect(failed.groups[0]).toMatchObject({ project: "beta", path: "/work/beta" });
  });

  it("uses the project's root, not the session's own folder, when the project is known", () => {
    const sessions = [session({ id: "deep", status: "waiting", workspace: "/work/mono/packages/ui" })];
    const sections = buildInbox({
      sessions,
      projects: buildProjectGroups(sessions, [{ path: "/work/mono/packages/ui", root: "/work/mono", repository: true }]),
      now: NOW,
    });
    expect(sections[0]!.groups[0]).toMatchObject({ project: "mono", path: "/work/mono" });
  });

  it("returns no groups for no rows", () => {
    expect(groupByProject([] as InboxItem[])).toEqual([]);
  });
});

describe("foldList", () => {
  it("shows the first rows and counts the rest", () => {
    expect(foldList([1, 2, 3, 4, 5], 3, false)).toEqual({ shown: [1, 2, 3], hidden: 2 });
  });

  it("shows everything once expanded", () => {
    expect(foldList([1, 2, 3, 4, 5], 3, true)).toEqual({ shown: [1, 2, 3, 4, 5], hidden: 0 });
  });

  it("does not fold a list at or under the limit", () => {
    expect(foldList([1, 2, 3], 3, false)).toEqual({ shown: [1, 2, 3], hidden: 0 });
    expect(foldList([], 3, false)).toEqual({ shown: [], hidden: 0 });
  });
});
