/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GoalSnapshot } from "../../shared/agent-contract";
import type { AgentSession, TranscriptItem } from "../backend/types";
import { DiffPanel, GoalProgressRow, Inspector, shouldClearCommitMessage } from "./inspector";
import type { AgentBackend } from "../backend/agent-backend";
import type { DiffSnapshot } from "../../shared/agent-contract";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function session(): AgentSession {
  return {
    id: "session-1",
    title: "Session",
    subtitle: "",
    workspace: "/tmp/project",
    runtime: "gjc",
    status: "running",
    updatedAt: new Date().toISOString(),
    pinned: false,
    unread: false,
    accent: "#ffffff",
    ownership: "gajae",
    attachment: "attached",
  } as AgentSession;
}

function taskTool(id: string, status: string): TranscriptItem {
  return {
    id,
    sessionId: "session-1",
    kind: "tool",
    name: "task",
    description: "task",
    status,
    createdAt: "now",
    subagents: [],
  } as unknown as TranscriptItem;
}

const noop = () => undefined;

function props(transcript: TranscriptItem[]) {
  return {
    session: session(),
    transcript,
    liveSubagents: [],
    resuming: false,
    onResume: noop,
    onClose: noop,
  } as unknown as Parameters<typeof Inspector>[0];
}

describe("Inspector", () => {
  it("is memoized so a streamed chunk cannot re-render the panel", () => {
    const marker = (Inspector as unknown as { $$typeof: symbol }).$$typeof;
    expect(String(marker)).toBe("Symbol(react.memo)");
  });

  it("still lists the subagents the transcript declares", () => {
    const markup = renderToStaticMarkup(
      createElement(Inspector, props([taskTool("call-1", "running")])),
    );
    expect(markup).toContain("subagent-card");
    expect(markup).not.toContain("실행된 서브 에이전트가 없습니다");
  });

  it("says so when no subagent ran", () => {
    const markup = renderToStaticMarkup(createElement(Inspector, props([])));
    expect(markup).toContain("실행된 서브 에이전트가 없습니다");
  });

  it("offers native expandable details and keeps shell results after completion", () => {
    const tool = { ...taskTool("shell-1", "completed"), name: "bash", output: "finished output" } as TranscriptItem;
    const markup = renderToStaticMarkup(createElement(Inspector, props([tool])));
    expect(markup).toContain("<details");
    expect(markup).toContain("finished output");
    expect(markup).toContain("완료");
  });

  it("names a refused call as refused, with its own calm state, and a failed one as failed", () => {
    const refused = renderToStaticMarkup(
      createElement(Inspector, props([{ ...taskTool("shell-1", "denied"), name: "bash" } as TranscriptItem, taskTool("agent-1", "denied")])),
    );
    expect(refused).toContain("거절함");
    expect(refused).not.toContain("실패");
    expect(refused).toContain("subagent-state--denied");
    expect(refused).toContain("subagent-card--denied");
    expect(refused).not.toContain("subagent-state--failed");
    const failed = renderToStaticMarkup(
      createElement(Inspector, props([{ ...taskTool("shell-1", "failed"), name: "bash" } as TranscriptItem])),
    );
    expect(failed).toContain("실패");
    expect(failed).toContain("subagent-state--failed");
    expect(failed).not.toContain("거절함");
  });

  it("does not mark a queued task complete", () => {
    const markup = renderToStaticMarkup(createElement(Inspector, props([taskTool("queued", "pending")])));
    expect(markup).toContain("subagent-card--waiting");
  });

  it("keeps activity sections independently collapsed during updates and reveals searched work", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const transcript = [taskTool("agent-1", "running"), {
      ...taskTool("shell-1", "completed"), name: "bash", output: "shell result",
    } as TranscriptItem];
    try {
      await act(async () => root.render(createElement(Inspector, props(transcript))));
      const sections = host.querySelectorAll<HTMLDetailsElement>(".inspector-work-section");
      expect(sections).toHaveLength(2);
      expect(sections[0]!.open).toBe(true);
      expect(sections[1]!.open).toBe(true);
      sections[0]!.open = false;
      expect(sections[1]!.open).toBe(true);
      sections[1]!.open = false;
      await act(async () => root.render(createElement(Inspector, props([...transcript]))));
      expect(sections[0]!.open).toBe(false);
      expect(sections[1]!.open).toBe(false);
      const card = sections[1]!.querySelector<HTMLDetailsElement>(".subagent-card")!;
      card.scrollIntoView = vi.fn();
      await act(async () => root.render(createElement(Inspector, {
        ...props(transcript), revealToolId: "shell-1",
      })));
      expect(sections[0]!.open).toBe(false);
      expect(sections[1]!.open).toBe(true);
      expect(card.open).toBe(true);
      expect(card.textContent).toContain("shell result");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("clears a commit message only after success and only if it was not edited", () => {
    const submittedRevision = 3;

    expect(shouldClearCommitMessage(false, submittedRevision, submittedRevision)).toBe(
      false,
    );

    expect(shouldClearCommitMessage(true, submittedRevision, submittedRevision)).toBe(
      true,
    );
    expect(shouldClearCommitMessage(true, submittedRevision, submittedRevision + 1)).toBe(
      false,
    );
  });
});

describe("GoalProgressRow", () => {
  const ultragoalGoal = (overrides: Partial<GoalSnapshot> = {}): GoalSnapshot => ({
    enabled: true,
    mode: "active",
    objective: "Ship workflow cards",
    completed: 1,
    total: 2,
    progress: {
      ultragoal: {
        objective: "Ship workflow cards",
        counts: { total: 3, complete: 1, active: 1, pending: 0, blocked: 0, superseded: 1 },
        stories: [
          { id: "S1", title: "Parse the snapshot", status: "complete", verificationReceipt: true },
          { id: "S2", title: "Render the cards", status: "active", verificationReceipt: false },
          { id: "S3", title: "Old plan", status: "parked", verificationReceipt: false },
        ],
        omittedStories: 2,
        current: { id: "S2", title: "Render the cards" },
      },
      workflows: [],
      omittedWorkflows: 0,
    },
    ...overrides,
  });

  async function mount(goal: GoalSnapshot, onOperate = vi.fn()) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(GoalProgressRow, { goal, busy: false, onOperate }));
    });
    return {
      host,
      onOperate,
      cleanup: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  }

  it("shows the ultragoal counts and current story, and expands the story ledger", async () => {
    const { host, cleanup } = await mount(ultragoalGoal());
    try {
      expect(host.querySelector(".goal-progress-copy strong")?.textContent).toBe("Ship workflow cards");
      expect(host.querySelector(".goal-progress-stories")?.textContent).toBe("스토리 1/3");
      expect(host.querySelector(".goal-progress-current")?.textContent).toBe("Render the cards");
      expect(host.querySelector(".goal-story-list")).toBeNull();
      const toggle = [...host.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-expanded") !== null,
      )!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const rows = [...host.querySelectorAll(".goal-story-list li")];
      expect(rows.map((row) => row.querySelector(".goal-story-status")?.textContent)).toEqual([
        "완료",
        "진행 중",
        "parked",
        undefined,
      ]);
      expect(rows[0]!.querySelector(".goal-story-receipt")?.textContent).toBe("검증 기록");
      expect(rows[1]!.querySelector(".goal-story-receipt")).toBeNull();
      expect(rows[3]!.textContent).toBe("스토리 2개 더 있음");
      expect(toggle.getAttribute("aria-controls")).toBe(
        host.querySelector(".goal-progress-list")?.id,
      );
    } finally {
      cleanup();
    }
  });

  it("offers only the operations the runtime takes (omp's goal has no complete)", async () => {
    const { host, cleanup } = await mount(ultragoalGoal({ progress: undefined, operations: ["pause", "resume", "drop"] }));
    try {
      expect([...host.querySelectorAll(".goal-progress-actions button")].map((button) => button.textContent?.trim())).toEqual([
        "일시정지",
        "해제",
      ]);
    } finally {
      cleanup();
    }
  });

  it("draws no controls where the backend cannot operate a goal, and still reports it", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(GoalProgressRow, { goal: ultragoalGoal(), busy: false }));
      });
      expect(host.querySelector(".goal-progress-actions")).toBeNull();
      expect(host.querySelector(".goal-progress-copy strong")?.textContent).toBe("Ship workflow cards");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("keeps pause and resume beside the story toggle", async () => {
    const active = await mount(ultragoalGoal());
    try {
      const pause = [...active.host.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "일시정지",
      )!;
      await act(async () => pause.click());
      expect(active.onOperate).toHaveBeenCalledWith("pause");
    } finally {
      active.cleanup();
    }
    const paused = await mount(ultragoalGoal({ mode: "paused" }));
    try {
      const resume = [...paused.host.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "재개",
      )!;
      await act(async () => resume.click());
      expect(paused.onOperate).toHaveBeenCalledWith("resume");
    } finally {
      paused.cleanup();
    }
  });

  it("lists the todo tasks behind the count and folds them again", async () => {
    const { host, cleanup } = await mount(
      ultragoalGoal({
        progress: undefined,
        tasks: [
          { content: "Parse the snapshot", status: "completed" },
          { content: "Render the cards", status: "in_progress" },
        ],
      }),
    );
    try {
      const toggle = host.querySelector<HTMLButtonElement>("[aria-expanded]")!;
      expect(toggle.textContent).toContain("Ship workflow cards");
      expect(host.querySelector(".goal-task-list")).toBeNull();
      await act(async () => toggle.click());
      const rows = [...host.querySelectorAll(".goal-task")];
      expect(rows.map((row) => row.textContent)).toEqual([
        "✓Parse the snapshot",
        "◐Render the cards",
      ]);
      expect(rows[1]!.classList.contains("goal-task--in_progress")).toBe(true);
      await act(async () => toggle.click());
      expect(host.querySelector(".goal-task-list")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("renders the plain goal row when no progress snapshot is available", async () => {
    const { host, cleanup } = await mount(ultragoalGoal({ progress: undefined }));
    try {
      expect(host.querySelector(".goal-progress-copy small")?.textContent).toBe("1/2");
      expect(host.querySelector(".goal-progress-stories")).toBeNull();
      expect(host.querySelector("[aria-expanded]")).toBeNull();
    } finally {
      cleanup();
    }
  });
});

describe("DiffPanel turn scope", () => {
  const diff = (turn: DiffSnapshot["turn"], scope?: DiffSnapshot["scope"]): DiffSnapshot => ({
    sessionId: "session-1",
    workspace: "/tmp/project",
    files: [],
    refreshedAt: "now",
    ...(scope ? { scope } : {}),
    ...(turn ? { turn } : {}),
  });
  const render = (snapshot: DiffSnapshot, onScopeChange: (scope: "all" | "turn") => void = noop): HTMLElement => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const backend = {
      getGitStatus: async () => ({ workspace: "/tmp/project", branch: "main", ahead: 0, behind: 0, files: [] }),
    } as unknown as AgentBackend;
    act(() => {
      root.render(
        createElement(DiffPanel, {
          session: session(),
          backend,
          diff: snapshot,
          loading: false,
          onRefresh: noop,
          onClose: noop,
          scope: "all",
          onScopeChange,
        }),
      );
    });
    return container;
  };
  const turnButton = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>(".diff-scope__option")].find((button) => button.textContent === "이번 턴");

  it("offers this turn's changes once the backend reports a turn baseline", () => {
    const onScopeChange = vi.fn();
    const container = render(diff({ state: "ready", startedAt: "2026-12-15T00:00:00.000Z" }), onScopeChange);
    const button = turnButton(container);
    expect(button?.disabled).toBe(false);
    act(() => button?.click());
    expect(onScopeChange).toHaveBeenCalledWith("turn");
  });

  it("explains why this turn cannot be shown and keeps its button off", () => {
    const container = render(diff({ state: "unavailable", reason: "no-turn" }));
    expect(turnButton(container)?.disabled).toBe(true);
    expect(container.querySelector(".diff-scope__reason")?.textContent).toBeTruthy();
  });

  it("hides the toggle when the backend reports no turn state", () => {
    expect(render(diff(undefined)).querySelector(".diff-scope")).toBeNull();
  });
});
