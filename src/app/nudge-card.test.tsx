/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NudgeCard } from "./nudge-card";
import { PEACOCK_REPO_URL, STAR_ON_GITHUB } from "./nudge-rules";
import {
  forgetNudgeState,
  getNudgeSnapshot,
  noteNudgeActiveDay,
  noteNudgeError,
  noteNudgeWin,
  setNudgesEnabled,
} from "./nudge-store";
import { MessageCopyButton } from "./primitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00Z");

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  window.localStorage.clear();
  forgetNudgeState();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.clear();
  forgetNudgeState();
  vi.unstubAllGlobals();
});

async function mount(...nodes: ReturnType<typeof createElement>[]): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement("div", null, ...nodes));
  });
  return host;
}

function armTheStarNudge(): void {
  for (let day = 0; day < 3; day += 1) noteNudgeActiveDay(START + day * DAY);
  noteNudgeWin("result_copied", START + 3 * DAY);
}

describe("NudgeCard", () => {
  it("draws nothing until a win armed the nudge", async () => {
    await mount(createElement(NudgeCard));
    expect(host!.querySelector(".nudge-card")).toBeNull();
  });

  it("appears on a win and goes away on an error, without being answered", async () => {
    await mount(createElement(NudgeCard));
    await act(async () => armTheStarNudge());
    expect(host!.querySelector(".nudge-card")).not.toBeNull();

    await act(async () => noteNudgeError());
    expect(host!.querySelector(".nudge-card")).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([]);
  });

  it("links to the repository, and following the link answers it for good", async () => {
    await mount(createElement(NudgeCard));
    await act(async () => armTheStarNudge());

    const link = host!.querySelector<HTMLAnchorElement>(".nudge-card__action")!;
    expect(link.href).toBe(PEACOCK_REPO_URL);
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noreferrer");
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => link.click());

    expect(host!.querySelector(".nudge-card")).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
    await act(async () => noteNudgeWin("task_finished", START + 4 * DAY));
    expect(host!.querySelector(".nudge-card")).toBeNull();
  });

  it("closing it is an answer too", async () => {
    await mount(createElement(NudgeCard));
    await act(async () => armTheStarNudge());

    await act(async () => host!.querySelector<HTMLButtonElement>(".nudge-card__close")!.click());

    expect(host!.querySelector(".nudge-card")).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
  });

  it("goes away when the person switches nudges off in Settings", async () => {
    await mount(createElement(NudgeCard));
    await act(async () => armTheStarNudge());

    await act(async () => setNudgesEnabled(false));

    expect(host!.querySelector(".nudge-card")).toBeNull();
  });
});

describe("a copied answer", () => {
  function stubClipboard(writeText: () => Promise<void>): void {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  }

  it("is a win once the text is on the clipboard", async () => {
    stubClipboard(async () => undefined);
    const onCopied = vi.fn();
    await mount(createElement(MessageCopyButton, { text: "결과", onCopied }));

    await act(async () => host!.querySelector<HTMLButtonElement>("button")!.click());

    expect(onCopied).toHaveBeenCalledOnce();
  });

  it("is not one when the clipboard refuses", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    const onCopied = vi.fn();
    await mount(createElement(MessageCopyButton, { text: "결과", onCopied }));

    await act(async () => host!.querySelector<HTMLButtonElement>("button")!.click());

    expect(onCopied).not.toHaveBeenCalled();
  });
});
