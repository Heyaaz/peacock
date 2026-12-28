/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import { setLanguageMode } from "../i18n";
import { NewSessionDialog, type NewSessionDialogProps, type NewSessionInput } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  setLanguageMode("ko");
});

const AGENTS: AgentAvailability[] = [
  { id: "claude", name: "Claude Code", installed: true, binary: "/bin/claude" },
  { id: "codex", name: "Codex", installed: true, binary: "/bin/codex" },
  { id: "antigravity", name: "Antigravity", installed: true, binary: "/bin/agy" },
  { id: "omp", name: "Oh My Pi", installed: true, binary: "/bin/omp" },
  { id: "gjc", name: "GJC", installed: true, binary: "/bin/gjc" },
  { id: "shell", name: "Shell", installed: true },
];

async function open(props: Partial<NewSessionDialogProps> = {}, { board = true } = {}) {
  (window as unknown as { agentControlDesktop: unknown }).agentControlDesktop = {
    terminal: { listAgents: vi.fn(async () => AGENTS) },
  };
  const created: NewSessionInput[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(NewSessionDialog, {
        defaultWorkspace: "/work/project",
        terminalSessions: true,
        choice: { agentKind: "claude", surface: "terminal" },
        onCancel: () => undefined,
        onCreate: (input) => {
          created.push(input);
        },
        offersOrchestrator: board,
        ...props,
      }),
    );
  });
  return { container, created };
}

const toggle = (container: HTMLElement): HTMLInputElement | null =>
  [...container.querySelectorAll<HTMLLabelElement>("label")]
    .find((label) => label.textContent?.includes("오케스트레이터"))
    ?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

async function choose(container: HTMLElement, agent: string) {
  await act(async () => {
    container.querySelector<HTMLInputElement>(`input[name="session-agent"][value="${agent}"]`)!.click();
  });
}

async function surface(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".session-kind-switch button")].find(
    (candidate) => candidate.textContent === label,
  )!;
  await act(async () => button.click());
}

async function submit(container: HTMLElement) {
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("NewSessionDialog orchestrator toggle", () => {
  it("is off to begin with and says what it is for", async () => {
    const { container, created } = await open();
    expect(toggle(container)!.checked).toBe(false);
    expect(container.textContent).toContain("다른 에이전트에게 작업을 맡길 수 있음");
    await submit(container);
    expect(created[0]).not.toHaveProperty("orchestrator");
  });

  it.each(["claude", "codex", "gjc", "antigravity"])("is offered to %s", async (agent) => {
    const { container, created } = await open();
    await choose(container, agent);
    await act(async () => toggle(container)!.click());
    await submit(container);
    expect(created[0]).toMatchObject({ orchestrator: true });
  });

  it.each(["omp", "shell"])("is not offered to %s, and a value chosen elsewhere does not go with it", async (agent) => {
    const { container, created } = await open();
    await act(async () => toggle(container)!.click());
    await choose(container, agent);
    expect(toggle(container)).toBeNull();
    await submit(container);
    expect(created[0]).not.toHaveProperty("orchestrator");
  });

  it("is offered to Antigravity only while it opens as a chat over ACP", async () => {
    const { container, created } = await open();
    await choose(container, "antigravity");
    await act(async () => toggle(container)!.click());
    await surface(container, "터미널");
    expect(toggle(container)).toBeNull();
    await submit(container);
    expect(created[0]).not.toHaveProperty("orchestrator");
  });

  it("is offered with a handed-over request, which opens in GJC", async () => {
    const { container, created } = await open({ prefill: { workspace: "/work/project", prompt: "fix it" } });
    await act(async () => toggle(container)!.click());
    await submit(container);
    expect(created[0]).toMatchObject({ orchestrator: true, initialPrompt: "fix it" });
  });

  it("is left out where the app cannot delegate", async () => {
    const { container } = await open({}, { board: false });
    expect(toggle(container)).toBeNull();
    expect(container.textContent).not.toContain("오케스트레이터");
  });

  it("is offered on a phone, where the host picks the folder, and goes with the request", async () => {
    delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
    const created: NewSessionInput[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(NewSessionDialog, {
          defaultWorkspace: "/work/project",
          offersOrchestrator: true,
          loadWorkspaceChoices: async () => [{ root: "/work/project", name: "project" }],
          onCancel: () => undefined,
          onCreate: (input) => {
            created.push(input);
          },
        }),
      );
    });
    await act(async () => toggle(container)!.click());
    await submit(container);
    expect(created[0]).toMatchObject({ orchestrator: true, workspace: "/work/project", isolation: "workspace" });
  });
});
