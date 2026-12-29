/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, TranscriptItem } from "../backend/types";
import type { AutomationDesktopBridge } from "../../shared/automation-ipc";
import { InboxView, type InboxViewProps } from "./inbox-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Tool = Extract<TranscriptItem, { kind: "tool" }>;
type Question = Extract<TranscriptItem, { kind: "question" }>;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let hidden = false;
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  hidden = false;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function session(id: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    title: `세션 ${id}`,
    subtitle: "",
    workspace: "/work/alpha",
    runtime: "gjc",
    status: "waiting",
    updatedAt: "now",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

function approval(id: string, sessionId: string, overrides: Partial<Tool> = {}): Tool {
  return {
    id,
    kind: "tool",
    sessionId,
    name: "bash",
    description: `rm ${id}`,
    command: `rm ${id}`,
    status: "approval-required",
    permissionOptions: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
    ],
    createdAt: "now",
    ...overrides,
  };
}

function question(id: string, sessionId: string, overrides: Partial<Question> = {}): Question {
  return {
    id,
    kind: "question",
    sessionId,
    question: "어느 쪽으로 할까요?",
    options: [{ label: "왼쪽" }, { label: "오른쪽" }],
    multi: false,
    status: "pending",
    answerable: true,
    createdAt: "now",
    tag: "pending",
    expectedSessionId: sessionId,
    ...overrides,
  };
}

function fixture(initial: Record<string, TranscriptItem[]>) {
  const store = { ...initial };
  const drop = (id: string) => {
    for (const key of Object.keys(store)) store[key] = store[key]!.filter((item) => item.id !== id);
  };
  const requests = {
    read: vi.fn(async (sessionId: string) => [...(store[sessionId] ?? [])]),
    resolveTool: vi.fn(async (toolId: string, _optionId: string, _comment?: string, _rule?: { prefix: string }) => {
      drop(toolId);
      return true;
    }),
    answerQuestion: vi.fn(async (_sessionId: string, gateId: string, _submission: unknown, _key: string) => {
      drop(gateId);
      return true;
    }),
  };
  return { store, drop, requests };
}

async function mount(props: Partial<InboxViewProps> & Pick<InboxViewProps, "sessions">) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onOpenSession = vi.fn();
  const onClose = vi.fn();
  const show = async (next: Partial<InboxViewProps> = {}) => {
    await act(async () => {
      root!.render(
        createElement(InboxView, {
          projects: [],
          transcripts: {},
          onOpenSession,
          onClose,
          ...props,
          ...next,
        }),
      );
    });
  };
  await show();
  return { show, onOpenSession, onClose };
}

const view = () => host!.querySelector<HTMLElement>("main.inbox-view")!;

function row(sessionId: string): HTMLButtonElement {
  const found = [...view().querySelectorAll<HTMLButtonElement>(".inbox-row__button")].find(
    (button) => button.querySelector("strong")?.textContent === `세션 ${sessionId}`,
  );
  if (!found) throw new Error(`no row for ${sessionId}`);
  return found;
}

const panel = () => view().querySelector<HTMLElement>(".inbox-request");

function button(text: string): HTMLButtonElement {
  const found = [...(panel()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (node) => node.textContent === text,
  );
  if (!found) throw new Error(`no button "${text}" in ${panel()?.textContent}`);
  return found;
}

const hasButton = (text: string) =>
  [...(panel()?.querySelectorAll("button") ?? [])].some((node) => node.textContent === text);

async function focus(target: HTMLElement) {
  await act(async () => target.focus());
}

async function click(target: HTMLElement) {
  await act(async () => target.click());
}

async function mouseClick(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
}

async function wait(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function key(target: EventTarget, init: KeyboardEventInit) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("answering from the Inbox", () => {
  it("unfolds only the clicked waiting row in place and reads that session alone", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")], b: [approval("call-b", "b")] });
    const { onOpenSession } = await mount({ sessions: [session("a", { updatedAtMs: 2 }), session("b")], requests });
    expect(row("a").getAttribute("aria-expanded")).toBe("false");
    expect(requests.read).not.toHaveBeenCalled();

    await click(row("a"));

    expect(onOpenSession).not.toHaveBeenCalled();
    expect(row("a").getAttribute("aria-expanded")).toBe("true");
    expect(row("a").getAttribute("aria-controls")).toBe(panel()!.id);
    expect(panel()!.querySelector(".approval-dock")?.textContent).toContain("rm call-a");
    expect(requests.read.mock.calls.every(([id]) => id === "a")).toBe(true);

    await click(row("b"));
    expect(view().querySelectorAll(".inbox-request")).toHaveLength(1);
    expect(row("a").getAttribute("aria-expanded")).toBe("false");
    expect(panel()!.textContent).toContain("rm call-b");

    await click(button("세션 열기"));
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("allows the call that is shown and folds the row", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await click(button("이번만 허용"));

    expect(requests.resolveTool).toHaveBeenCalledExactlyOnceWith("call-a", "allow_once", undefined, undefined);
    expect(panel()).toBeNull();
    expect(row("a").getAttribute("aria-expanded")).toBe("false");
  });

  it("sends the reason typed for a refusal", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await type(panel()!.querySelector<HTMLInputElement>(".approval-dock-comment")!, "다른 방법으로");
    await click(button("거절"));

    expect(requests.resolveTool).toHaveBeenCalledExactlyOnceWith("call-a", "reject_once", "다른 방법으로", undefined);
  });

  it("answers a question for that session and that question", async () => {
    const { requests } = fixture({ a: [question("gate-a", "a")] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await click(button("2오른쪽"));

    expect(requests.answerQuestion).toHaveBeenCalledExactlyOnceWith(
      "a",
      "gate-a",
      { selected: ["오른쪽"] },
      expect.stringContaining("gajae-gate-gate-a-"),
    );
    expect(panel()).toBeNull();
  });

  it("stays unfolded while the same question still waits after an answer", async () => {
    const { requests, store } = fixture({ a: [question("gate-a", "a")] });
    requests.answerQuestion.mockImplementation(async () => {
      store.a = [question("gate-a", "a", { status: "rejected", error: "다른 값을 넣어 주세요" })];
      return true;
    });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await click(button("1왼쪽"));

    expect(panel()!.textContent).toContain("다른 값을 넣어 주세요");
    expect(button("2오른쪽").disabled).toBe(false);
  });

  it("takes no focus and no page keys when it unfolds", async () => {
    const { requests } = fixture({ a: [question("gate-a", "a"), approval("call-a", "a")] });
    await mount({ sessions: [session("a")], requests });
    await focus(row("a"));
    await click(row("a"));

    expect(document.activeElement).toBe(row("a"));
    await act(async () => (document.activeElement as HTMLElement).blur());
    await key(document.body, { key: "1" });
    await key(document.body, { key: "Enter" });

    expect(document.activeElement).toBe(document.body);
    expect(requests.resolveTool).not.toHaveBeenCalled();
    expect(requests.answerQuestion).not.toHaveBeenCalled();
  });

  it.each([
    ["a folded argument", { name: "edit", command: JSON.stringify({ path: "/a", old_string: "x".repeat(400) }) }],
    ["a long field", { name: "write", command: JSON.stringify({ path: "/a", content: "y".repeat(2_000) }) }],
    ["a command cut before it arrived", { command: `echo ${"z".repeat(12_000)}…` }],
    ["a preview of a longer call", { command: '{"command":"echo hi","content":"abc\n\n[Preview truncated; full content available as artifact]' }],
    ["an argument nested too deep to show", { name: "deploy", command: JSON.stringify({ plan: { a: { b: { c: { d: { e: "hidden" } } } } } }) }],
    ["a diff cut before it arrived", { name: "edit", command: undefined, diff: `+${"d".repeat(12_000)}…` }],
  ] satisfies [string, Partial<Tool>][])("offers no allow button for %s", async (_name, overrides) => {
    const { requests } = fixture({ a: [approval("call-a", "a", overrides)] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    expect(panel()!.textContent).toContain("내용이 길어 세션에서 확인해야 합니다.");
    expect(hasButton("이번만 허용")).toBe(false);
    expect(hasButton("앞부분 항상 허용")).toBe(false);
    expect(hasButton("세션 열기")).toBe(true);
    await click(button("거절"));
    expect(requests.resolveTool).toHaveBeenCalledWith("call-a", "reject_once", undefined, undefined);
  });

  it("allows a long command, which is never cut", async () => {
    const { requests } = fixture({
      a: [approval("call-a", "a", { command: JSON.stringify({ command: `echo ${"z".repeat(3_000)}` }) })],
    });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    expect(panel()!.textContent).not.toContain("내용이 길어");
    expect(hasButton("이번만 허용")).toBe(true);
  });

  it.each([
    ["nothing is pending in the transcript", session("a"), [] as TranscriptItem[]],
    [
      "the session cannot take approvals",
      session("a", { runtime: "herdr", capabilities: { approvals: false } }),
      [approval("call-a", "a")],
    ],
    [
      "the session cannot take answers",
      session("a", { runtime: "herdr", capabilities: { approvals: true } }),
      [question("gate-a", "a")],
    ],
    ["the call offers no choices", session("a"), [approval("call-a", "a", { permissionOptions: [] })]],
    ["the request belongs to another session", session("a"), [approval("call-b", "b")]],
  ])("points to the session when %s", async (_name, waiting, items) => {
    const { requests } = fixture({ a: items });
    await mount({ sessions: [waiting], requests });
    await click(row("a"));

    expect(panel()!.textContent).toContain("이 요청은 세션에서 답해야 합니다.");
    expect(panel()!.querySelector(".approval-dock, .question-card")).toBeNull();
    expect(hasButton("세션 열기")).toBe(true);
  });

  it("says it is reading, then points to the session when the read fails", async () => {
    const { requests } = fixture({});
    let fail!: (error: Error) => void;
    requests.read.mockImplementation(
      () => new Promise<TranscriptItem[]>((_resolve, reject) => (fail = reject)),
    );
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    expect(panel()!.textContent).toContain("요청을 읽는 중…");
    await act(async () => fail(new Error("offline")));
    expect(panel()!.textContent).toContain("이 요청은 세션에서 답해야 합니다.");
  });

  it("stays unfolded after a failed approval so it can be answered again", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    requests.resolveTool.mockImplementationOnce(async () => false);
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await click(button("이번만 허용"));
    expect(panel()).not.toBeNull();
    expect(panel()!.querySelector("fieldset")!.disabled).toBe(false);

    await click(button("이번만 허용"));
    expect(requests.resolveTool).toHaveBeenCalledTimes(2);
    expect(panel()).toBeNull();
  });

  it("unlocks the question card after a failed answer and keeps what was typed", async () => {
    const { requests } = fixture({ a: [question("gate-a", "a")] });
    requests.answerQuestion.mockImplementationOnce(async () => false);
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    const other = () => panel()!.querySelector<HTMLInputElement>(".question-other input")!;

    await type(other(), "가운데");
    await click(button("보내기"));

    expect(other().value).toBe("가운데");
    expect(other().disabled).toBe(false);
    await click(button("보내기"));
    expect(requests.answerQuestion).toHaveBeenCalledTimes(2);
    expect(panel()).toBeNull();
  });

  it("unlocks a CLI question card after a failed answer", async () => {
    const cli = { requestId: "r1", interaction: "selector" as const, selectedOptions: [], controls: [] };
    const { requests } = fixture({ a: [question("gate-a", "a", { cli })] });
    requests.answerQuestion.mockImplementationOnce(async () => false);
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await click(button("1왼쪽"));
    expect(button("1왼쪽").disabled).toBe(false);
    await click(button("1왼쪽"));
    expect(requests.answerQuestion).toHaveBeenCalledTimes(2);
  });

  it("sends one answer however often the button is pressed, even across a fold", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    let finish!: (sent: boolean) => void;
    requests.resolveTool.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    const allow = button("이번만 허용");

    await act(async () => {
      allow.click();
      allow.click();
    });
    expect(panel()!.querySelector("fieldset")!.disabled).toBe(true);
    await click(row("a"));
    await click(row("a"));
    expect(panel()!.querySelector("fieldset")!.disabled).toBe(true);
    await click(button("이번만 허용"));

    expect(requests.resolveTool).toHaveBeenCalledTimes(1);
    await act(async () => finish(true));
    expect(panel()).toBeNull();
  });

  it("does not fold another row when an earlier answer arrives late", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")], b: [approval("call-b", "b")] });
    let finish!: (sent: boolean) => void;
    requests.resolveTool.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));
    await mount({ sessions: [session("a", { updatedAtMs: 2 }), session("b")], requests });
    await click(row("a"));
    await click(button("이번만 허용"));
    await click(row("b"));
    await focus(row("b"));

    await act(async () => finish(true));

    expect(panel()!.textContent).toContain("rm call-b");
    expect(document.activeElement).toBe(row("b"));
  });

  it("moves the focus to the next waiting row once the answered session leaves, without unfolding it", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")], b: [approval("call-b", "b")] });
    const rows = [session("a", { updatedAtMs: 2 }), session("b")];
    const { show } = await mount({ sessions: rows, requests });
    await click(row("a"));
    await focus(button("이번만 허용"));

    await click(button("이번만 허용"));
    expect(document.activeElement).toBe(row("a"));

    await show({ sessions: [{ ...rows[0]!, status: "running" }, rows[1]!] });

    expect(document.activeElement).toBe(row("b"));
    expect(row("b").getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
  });

  it("moves the focus on when the session leaves before the answer comes back", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")], b: [approval("call-b", "b")] });
    let finish!: (sent: boolean) => void;
    requests.resolveTool.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const rows = [session("a", { updatedAtMs: 2 }), session("b")];
    const { show } = await mount({ sessions: rows, requests });
    await click(row("a"));
    await focus(button("이번만 허용"));
    await click(button("이번만 허용"));

    await show({ sessions: [{ ...rows[0]!, status: "running" }, rows[1]!] });
    await act(async () => finish(true));

    expect(document.activeElement).toBe(row("b"));
    expect(panel()).toBeNull();
  });

  it("forgets the unfolded row once its session stops waiting", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    const { show } = await mount({ sessions: [session("a")], requests });
    await click(row("a"));

    await show({ sessions: [session("a", { status: "running" })] });
    expect(panel()).toBeNull();
    await show({ sessions: [session("a")] });

    expect(panel()).toBeNull();
    expect(row("a").getAttribute("aria-expanded")).toBe("false");
  });

  it("ignores a pointer click that lands as a new approval replaces the old one", async () => {
    const { requests, store } = fixture({ a: [approval("call-1", "a")] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    await wait(400);
    const old = button("이번만 허용");

    store.a = [approval("call-2", "a")];
    await wait(1_100);
    expect(panel()!.textContent).toContain("rm call-2");
    expect(old.isConnected).toBe(false);
    await mouseClick(button("이번만 허용"));
    expect(requests.resolveTool).not.toHaveBeenCalled();

    await wait(400);
    await mouseClick(button("이번만 허용"));
    expect(requests.resolveTool).toHaveBeenCalledExactlyOnceWith("call-2", "allow_once", undefined, undefined);
  });

  it("ignores a pointer click that lands as a new question replaces the old one", async () => {
    const { requests, store } = fixture({ a: [question("gate-1", "a")] });
    await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    await wait(400);

    store.a = [question("gate-2", "a")];
    await wait(1_100);
    await mouseClick(button("1왼쪽"));
    expect(requests.answerQuestion).not.toHaveBeenCalled();

    await wait(400);
    await mouseClick(button("1왼쪽"));
    expect(requests.answerQuestion).toHaveBeenCalledWith("a", "gate-2", { selected: ["왼쪽"] }, expect.any(String));
  });

  it("reads once a second while unfolded, pauses while hidden and stops when folded", async () => {
    vi.useFakeTimers();
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    await mount({ sessions: [session("a")], requests });
    const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    await click(row("a"));
    await tick(2_000);
    expect(requests.read).toHaveBeenCalledTimes(3);

    hidden = true;
    await tick(5_000);
    const paused = requests.read.mock.calls.length;
    await tick(5_000);
    expect(requests.read).toHaveBeenCalledTimes(paused);

    hidden = false;
    await click(row("a"));
    await tick(5_000);
    expect(requests.read).toHaveBeenCalledTimes(paused);
  });

  it("folds on Escape first and leaves the Inbox on the next one", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    const { onClose } = await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    await focus(button("이번만 허용"));

    await key(button("이번만 허용"), { key: "Escape" });
    expect(panel()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row("a"));

    await key(row("a"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves a typed reason with Escape without folding or closing", async () => {
    const { requests } = fixture({ a: [approval("call-a", "a")] });
    const { onClose } = await mount({ sessions: [session("a")], requests });
    await click(row("a"));
    const reason = () => panel()!.querySelector<HTMLInputElement>(".approval-dock-comment")!;
    await type(reason(), "안 됩니다");
    await focus(reason());

    await key(reason(), { key: "Escape", isComposing: true });
    expect(document.activeElement).toBe(reason());
    await key(reason(), { key: "Escape" });

    expect(document.activeElement).toBe(row("a"));
    expect(reason().value).toBe("안 됩니다");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("folds an unfolded automation output on Escape before closing", async () => {
    const finished = new Date(Date.now() - 60_000).toISOString();
    const automations: AutomationDesktopBridge = {
      list: async () => [
        {
          id: "auto",
          name: "야간 점검",
          prompt: "check",
          workspace: "/work/beta",
          schedule: { kind: "daily", time: "09:00" },
          enabled: true,
          worktree: true,
          createdAt: finished,
          updatedAt: finished,
          nextRunAt: null,
        },
      ],
      listRuns: async () => [
        { id: "run", automationId: "auto", status: "completed", startedAt: finished, finishedAt: finished, exitCode: 0, output: "모두 통과", error: "" },
      ],
      create: vi.fn(),
      updateEnabled: vi.fn(),
      delete: vi.fn(),
      runNow: vi.fn(),
    };
    const { onClose } = await mount({ sessions: [], automations });
    await vi.waitFor(() => expect(view().querySelector(".inbox-row__button")).not.toBeNull());
    await click(view().querySelector<HTMLButtonElement>(".inbox-row__button")!);

    await key(document.body, { key: "Escape" });
    expect(view().querySelector(".inbox-row__output")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await key(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens the session as before where this device may not answer", async () => {
    const { onOpenSession } = await mount({ sessions: [session("a")] });
    expect(row("a").hasAttribute("aria-expanded")).toBe(false);

    await click(row("a"));

    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("a");
    expect(panel()).toBeNull();
  });

  it("opens the session from rows that are not waiting", async () => {
    const { requests } = fixture({});
    const { onOpenSession } = await mount({ sessions: [session("a", { status: "running" })], requests });

    await click(row("a"));

    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith("a");
    expect(requests.read).not.toHaveBeenCalled();
  });
});
