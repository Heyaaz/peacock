/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteSessionRoot } from "../../shared/remote-mobile";
import { setLanguageMode } from "../i18n";
import { NewSessionDialog, type NewSessionInput } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

/** The dialog as a phone opens it: no desktop preload, and the host's list of folders. */
async function open(roots: RemoteSessionRoot[] | Error, defaultWorkspace = "/Users/me/elsewhere") {
  expect(window.agentControlDesktop).toBeUndefined();
  const created: NewSessionInput[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      createElement(NewSessionDialog, {
        defaultWorkspace,
        loadWorkspaceChoices: () => (roots instanceof Error ? Promise.reject(roots) : Promise.resolve(roots)),
        onCancel: () => undefined,
        onCreate: (input) => {
          created.push(input);
        },
      }),
    );
  });
  return { container, created };
}

async function submit(container: HTMLElement) {
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const ROOTS = [
  { root: "/Users/me/peacock", name: "peacock" },
  { root: "/Users/me/site", name: "site" },
];

describe("a new session on a phone (design M5)", () => {
  it("picks the folder from the host's list, in the folder itself, never a worktree", async () => {
    const { container, created } = await open(ROOTS);
    expect(container.querySelector(".isolation-options")).toBeNull();
    expect(container.querySelector(".project-location-field")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('.dropdown-trigger[aria-label="폴더"]')!;
    // the folder the dialog opened on is not offered, so the first offered one stands
    expect(trigger.textContent).toContain("peacock");
    await act(async () => trigger.click());
    const site = [...container.querySelectorAll<HTMLButtonElement>('.dropdown-menu [role="option"]')].find((option) =>
      option.textContent?.includes("site"),
    )!;
    await act(async () => site.click());
    await submit(container);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ workspace: "/Users/me/site", isolation: "workspace" });
    expect(created[0]!.worktreeBranch).toBeUndefined();
  });

  it("keeps the folder it opened on when the host offers it", async () => {
    const { container, created } = await open(ROOTS, "/Users/me/site");
    await submit(container);
    expect(created[0]?.workspace).toBe("/Users/me/site");
  });

  it("says why nothing can start when the host offers no folder, and starts nothing", async () => {
    const { container, created } = await open([]);
    expect(container.textContent).toContain("휴대폰에서 시작할 수 있는 프로젝트 폴더가 없습니다");
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    await submit(container);
    expect(created).toEqual([]);
  });

  it("shows the host's refusal in place of the list", async () => {
    const { container } = await open(new Error("This device is view-only"));
    expect(container.textContent).toContain("This device is view-only");
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  });
});
