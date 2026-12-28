/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TrustAnswer, TrustDecision, TrustPrompt } from "../../shared/agent-contract";
import { TrustPromptCard } from "./trust-prompt-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prompt = { id: "card-1", path: "/Users/someone/projects/" + "very-long-folder-name-".repeat(6) };

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

async function mount(onAnswer: (decision: TrustDecision) => Promise<TrustAnswer>, shown: TrustPrompt = prompt) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(TrustPromptCard, { prompt: shown, onAnswer }));
  });
  return host;
}

const button = (node: HTMLElement, label: string) =>
  [...node.querySelectorAll("button")].find((entry) => entry.textContent === label)!;

const tap = async (element: HTMLElement, detail = 0) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  });

describe("the folder trust card", () => {
  it("shows the whole path, says trust is kept, and offers only the two choices", async () => {
    const node = await mount(async () => "trusted");
    expect(node.querySelector(".approval-dock strong")!.textContent).toBe("이 폴더를 신뢰할까요?");
    expect(node.querySelector(".approval-dock-path")!.textContent).toBe(prompt.path);
    expect(node.textContent).toContain("신뢰는 이 폴더에 계속 저장됩니다.");
    expect([...node.querySelectorAll("button")].map((entry) => entry.textContent)).toEqual(["신뢰하고 시작", "취소"]);
    expect(node.querySelector("input, textarea")).toBeNull();
  });

  it("says the whole repository is trusted, and shows the working folder apart from it", async () => {
    const node = await mount(async () => "trusted", {
      id: "card-2",
      path: "/Users/someone/projects/app",
      repository: true,
      workspace: "/Users/someone/projects/app.gajae-worktrees/fix",
    });
    expect(node.querySelector(".approval-dock strong")!.textContent).toBe("이 저장소를 신뢰할까요?");
    expect([...node.querySelectorAll(".approval-dock-path")].map((entry) => entry.textContent)).toEqual([
      "/Users/someone/projects/app",
      "/Users/someone/projects/app.gajae-worktrees/fix",
    ]);
    expect(node.textContent).toContain("저장소 전체를 신뢰하며, 신뢰는 계속 저장됩니다.");
    expect(node.textContent).toContain("작업 폴더");
    expect(node.textContent).not.toContain("신뢰는 이 폴더에 계속 저장됩니다.");
  });

  it("shows no second path when the repository root is the working folder", async () => {
    const node = await mount(async () => "trusted", { id: "card-3", path: "/w", repository: true });
    expect(node.querySelectorAll(".approval-dock-path")).toHaveLength(1);
    expect(node.textContent).not.toContain("작업 폴더");
  });

  it("wraps a long path inside a narrow screen instead of cutting or scrolling it sideways", () => {
    const rule = /\.approval-dock \.approval-dock-path \{([^}]*)\}/u.exec(readFileSync("src/app/approval-dock.css", "utf8"))?.[1] ?? "";
    expect(rule).toMatch(/white-space: pre-wrap;/u);
    expect(rule).toMatch(/overflow-wrap: anywhere;/u);
    expect(rule).toMatch(/overflow: visible;/u);
    expect(rule).not.toMatch(/text-overflow/u);
  });

  it.each([
    ["신뢰하고 시작", "trust", "trusted"],
    ["취소", "cancel", "cancelled"],
  ] as const)("sends %s once", async (label, decision, outcome) => {
    const onAnswer = vi.fn(async () => outcome as TrustAnswer);
    const node = await mount(onAnswer);
    await tap(button(node, label));
    await tap(button(node, label));
    await tap(button(node, "취소"));
    expect(onAnswer.mock.calls).toEqual([[decision]]);
    expect([...node.querySelectorAll("button")].every((entry) => entry.disabled)).toBe(true);
  });

  it("ignores a tap that lands as the card appears", async () => {
    const onAnswer = vi.fn(async () => "trusted" as const);
    const node = await mount(onAnswer);
    await tap(button(node, "신뢰하고 시작"), 1);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("sends the person to the Mac when the Mac could not be sure of its screen", async () => {
    const node = await mount(async () => "answer-on-host");
    await tap(button(node, "신뢰하고 시작"));
    expect(node.querySelector('[role="status"]')!.textContent).toBe("Mac에서 답해 주세요.");
  });

  it("says why an answer did not arrive and lets it be sent again", async () => {
    const onAnswer = vi.fn(async (): Promise<TrustAnswer> => {
      throw new Error("연결이 끊겼습니다");
    });
    const node = await mount(onAnswer);
    await tap(button(node, "신뢰하고 시작"));
    expect(node.querySelector('[role="status"]')!.textContent).toContain("연결이 끊겼습니다");
    await tap(button(node, "신뢰하고 시작"));
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });
});
