/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ChatMessage } from "../../shared/agent-contract";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import { setLanguageMode } from "../i18n";
import { HandoffDialog } from "./handoff-dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setLanguageMode("ko");
});

const SOURCE: AgentSession = {
  id: "source-1",
  title: "정리 작업",
  subtitle: "project",
  workspace: "/work/project",
  runtime: "gjc",
  status: "idle",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#ff8a34",
  ownership: "gajae",
  attachment: "attached",
};

const MESSAGE: ChatMessage = {
  id: "m1",
  kind: "message",
  sessionId: "source-1",
  role: "user",
  content: "재시도를 고쳐 주세요.",
  createdAt: "2026-12-05T00:00:00.000Z",
};

const AGENTS: AgentAvailability[] = [
  { id: "claude", name: "Claude Code", installed: true, binary: "/bin/claude" },
  { id: "omp", name: "Oh My Pi", installed: true, binary: "/bin/omp" },
  { id: "antigravity", name: "Antigravity", installed: true, binary: "/bin/agy" },
  { id: "gjc", name: "GJC", installed: true, binary: "/bin/gjc" },
];

async function open(
  overrides: {
    transcript?: ChatMessage[];
    agents?: AgentAvailability[];
    onHandoff?: (target: string) => Promise<void>;
  } = {},
) {
  Object.assign(window, {
    agentControlDesktop: {
      terminal: { listAgents: vi.fn(async () => overrides.agents ?? AGENTS) },
    },
  });
  const handed: string[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(HandoffDialog, {
        source: SOURCE,
        transcript: overrides.transcript ?? [MESSAGE],
        onCancel: () => undefined,
        onHandoff: async (target: string) => {
          handed.push(target);
          await overrides.onHandoff?.(target);
        },
      }),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, handed };
}

async function submit(container: HTMLElement) {
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("HandoffDialog", () => {
  it("offers chat agents and Claude's terminal, never the source", async () => {
    const { container } = await open();
    const values = [...container.querySelectorAll<HTMLInputElement>('input[name="handoff-agent"]')].map(
      (input) => input.value,
    );
    expect(values).toEqual(["claude", "omp", "codex", "antigravity"]);
    expect(container.querySelector<HTMLInputElement>('input[name="handoff-agent"]:checked')?.value).toBe(
      "claude",
    );
    expect(container.textContent).toContain("재시도를 고쳐 주세요.");
    expect(container.textContent).toContain("터미널에서 시작합니다");
  });

  it("offers Codex's terminal and says how it starts", async () => {
    const { container, handed } = await open({
      agents: [...AGENTS, { id: "codex", name: "Codex", installed: true, binary: "/bin/codex" }],
    });
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[value="codex"]')!.click();
    });
    expect(container.textContent).toContain("Codex는 터미널에서 시작합니다");
    await submit(container);
    expect(handed).toEqual(["codex"]);
  });

  it("hands over to the chosen agent", async () => {
    const { container, handed } = await open();
    const antigravity = container.querySelector<HTMLInputElement>('input[value="antigravity"]')!;
    await act(async () => {
      antigravity.click();
    });
    await submit(container);
    expect(handed).toEqual(["antigravity"]);
  });

  it("keeps an unavailable target visible but disabled", async () => {
    const { container } = await open({
      agents: AGENTS.map((agent) =>
        agent.id === "omp"
          ? { ...agent, installed: false, reason: "not found" }
          : agent,
      ),
    });
    const omp = container.querySelector<HTMLInputElement>('input[value="omp"]')!;
    expect(omp.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[name="handoff-agent"]:checked')?.value).toBe(
      "claude",
    );
  });

  it("refuses an empty conversation and shows a failed handoff", async () => {
    const empty = await open({ transcript: [] });
    expect(empty.container.textContent).toContain("아직 이어갈 대화가 없습니다");
    expect(
      empty.container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
    ).toBe(true);
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";

    const failing = await open({
      onHandoff: async () => {
        throw new Error("에이전트를 찾지 못했습니다");
      },
    });
    await submit(failing.container);
    expect(failing.container.textContent).toContain("에이전트를 찾지 못했습니다");
  });
});
