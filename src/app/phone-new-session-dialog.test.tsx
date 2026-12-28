/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteStartableAgent } from "../../shared/remote-agents";
import { setLanguageMode } from "../i18n";
import { NewSessionDialog, type NewSessionDialogProps, type NewSessionInput } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const AGENTS: RemoteStartableAgent[] = [
  { id: "claude", name: "Claude Code", version: "2.1.0", installed: true, runtime: "herdr", surface: "terminal" },
  { id: "omp", name: "Oh My Pi", installed: true, runtime: "omp-rpc", surface: "chat" },
  { id: "codex", name: "Codex", installed: true, runtime: "herdr", surface: "terminal" },
  { id: "antigravity", name: "Antigravity", installed: true, runtime: "antigravity-acp", surface: "chat" },
  { id: "gjc", name: "GJC", installed: true, runtime: "gjc", surface: "chat" },
];

async function open(
  load: () => Promise<RemoteStartableAgent[] | null> = async () => AGENTS,
  props: Partial<NewSessionDialogProps> = {},
) {
  const created: NewSessionInput[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(NewSessionDialog, {
        defaultWorkspace: "/work/alpha",
        loadWorkspaceChoices: async () => [{ root: "/work/alpha", name: "alpha" }],
        loadAgentChoices: load,
        offersOrchestrator: true,
        onCancel: () => undefined,
        onCreate: (input) => {
          created.push(input);
        },
        ...props,
      }),
    );
  });
  return { container, created };
}

const agents = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLInputElement>('input[name="session-agent"]')].map((input) => input.value);

const pick = async (container: HTMLElement, id: string) =>
  act(async () => container.querySelector<HTMLInputElement>(`input[name="session-agent"][value="${id}"]`)!.click());

const orchestrator = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLLabelElement>("label")]
    .find((label) => label.textContent?.includes("오케스트레이터"))
    ?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

const start = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function submit(container: HTMLElement) {
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("new session on a phone", () => {
  it("offers the agents the Mac has, with nothing the Mac would throw away", async () => {
    const { container } = await open(async () => AGENTS, {
      agentDefaults: { claude: { launch: { permissionMode: "plan" } } } as never,
    });
    expect(agents(container)).toEqual(["claude", "omp", "codex", "antigravity", "gjc"]);
    expect(container.querySelector<HTMLInputElement>('input[name="session-agent"]:checked')!.value).toBe("claude");
    expect(container.textContent).toContain("2.1.0");
    expect(container.textContent).toContain("에이전트와 작업할 폴더를 고르세요.");
    expect(container.textContent).not.toContain("승인 방식");
    expect(container.querySelector(".session-kind-switch")).toBeNull();
    expect(container.textContent).not.toContain("별도 복사본에서 작업");
    expect(container.querySelector(".project-location-field")).toBeNull();
  });

  it("names the chosen agent and its screen, without any launch option", async () => {
    const { container, created } = await open(async () => AGENTS, {
      agentDefaults: { claude: { launch: { permissionMode: "plan" } } } as never,
    });
    await submit(container);
    await pick(container, "antigravity");
    await submit(container);
    expect(created).toEqual([
      { title: "alpha", workspace: "/work/alpha", kind: "terminal", agentKind: "claude", surface: "terminal", remember: true },
      { title: "alpha", workspace: "/work/alpha", kind: "terminal", agentKind: "antigravity", surface: "chat", remember: true },
    ]);
  });

  it("offers orchestrator mode to claude, codex, agy and GJC, and not to omp", async () => {
    const { container, created } = await open();
    for (const id of ["claude", "codex", "antigravity", "gjc"]) {
      await pick(container, id);
      expect(orchestrator(container)).not.toBeNull();
    }
    await pick(container, "omp");
    expect(orchestrator(container)).toBeNull();
    await pick(container, "codex");
    await act(async () => orchestrator(container)!.click());
    await submit(container);
    expect(created[0]).toMatchObject({ agentKind: "codex", orchestrator: true });
  });

  it("starts GJC the way it did before when GJC is chosen", async () => {
    const { container, created } = await open();
    await pick(container, "gjc");
    await submit(container);
    expect(created[0]).toMatchObject({ workspace: "/work/alpha", isolation: "workspace" });
    expect(created[0]).not.toHaveProperty("kind");
    expect(created[0]).not.toHaveProperty("agentKind");
  });

  it("keeps the remembered agent", async () => {
    const { container } = await open(async () => AGENTS, { choice: { agentKind: "codex", surface: "terminal" } });
    expect(container.querySelector<HTMLInputElement>('input[name="session-agent"]:checked')!.value).toBe("codex");
  });

  it.each([
    ["an older Mac has no list", async () => null],
    [
      "the list cannot be read",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("starts only GJC when %s", async (_why, load) => {
    const { container, created } = await open(load, { choice: { agentKind: "claude", surface: "terminal" } });
    expect(agents(container)).toEqual([]);
    expect(container.textContent).toContain("여기서는 GJC 세션만 시작할 수 있습니다.");
    await submit(container);
    expect(created[0]).not.toHaveProperty("kind");
  });

  it("does not start anything before it knows which agents there are", async () => {
    let answer!: (list: RemoteStartableAgent[]) => void;
    const { container } = await open(() => new Promise((resolve) => (answer = resolve)));
    expect(start(container).disabled).toBe(true);
    await act(async () => answer(AGENTS));
    expect(start(container).disabled).toBe(false);
  });

  it("stays inside a 390px screen", () => {
    const css = readFileSync("src/App.css", "utf8");
    const rule = /\.modal-backdrop:has\(> \.new-session-dialog\)\s*\{([^}]*)\}/u.exec(css)?.[1] ?? "";
    const inset = Number(/padding-inline:\s*(\d+)px/u.exec(rule)?.[1]);
    const gutter = Number(/\.new-session-dialog \{[^}]*width:\s*min\(520px, calc\(100vw - (\d+)px\)\)/u.exec(css)?.[1]);
    expect(inset * 2).toBe(gutter);
  });
});
