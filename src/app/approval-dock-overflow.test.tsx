/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolActivity } from "../backend/types";
import { ApprovalDock } from "./approval-dock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const appCss = readFileSync("src/App.css", "utf8");
const dockCss = readFileSync("src/app/approval-dock.css", "utf8");

function declarations(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return [...css.matchAll(new RegExp(`(?:^|[},])\\s*${escaped}\\s*(?:,[^{}]*)?\\{([^}]*)\\}`, "gmu"))]
    .map((match) => match[1])
    .join("\n");
}

const bash = (id: string, command: string): ToolActivity => ({
  id,
  sessionId: "session-1",
  kind: "tool",
  name: "bash",
  description: "Run it",
  command: JSON.stringify({ command }),
  status: "approval-required",
  createdAt: "now",
  permissionOptions: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
});

let root: Root | undefined;
let height = { scroll: 0, client: 0 };

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function render(tools: ToolActivity[]) {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height.scroll);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height.client);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = (focusedId: string) => act(() => {
    root!.render(createElement(ApprovalDock, {
      pending: tools, focusedId, onFocusChange: vi.fn(), onResolveTool: vi.fn(),
    }));
  });
  show(tools[0]!.id);
  return { show, body: () => container.querySelector<HTMLElement>(".approval-dock-body")! };
}

describe("approval dock overflow", () => {
  it("shows a long command whole", () => {
    height = { scroll: 100, client: 100 };
    const command = Array.from({ length: 40 }, (_, line) => `echo step-${line}`).join(" &&\n");
    const dock = render([bash("a", command)]);
    expect(dock.body().querySelector(".tool-approval-fields dd")?.textContent).toBe(command);
  });

  it("marks the body only while more of it is below", () => {
    height = { scroll: 400, client: 100 };
    const dock = render([bash("a", "echo one")]);
    expect(dock.body().hasAttribute("data-more")).toBe(true);
    act(() => {
      dock.body().scrollTop = 300;
      dock.body().dispatchEvent(new Event("scroll"));
    });
    expect(dock.body().hasAttribute("data-more")).toBe(false);
    act(() => {
      dock.body().scrollTop = 0;
      dock.body().dispatchEvent(new Event("scroll"));
    });
    expect(dock.body().hasAttribute("data-more")).toBe(true);
  });

  it("leaves a body that fits unmarked and starts the next request at its top", () => {
    height = { scroll: 100, client: 100 };
    const dock = render([bash("a", "echo one"), bash("b", "echo two")]);
    expect(dock.body().hasAttribute("data-more")).toBe(false);
    dock.body().scrollTop = 40;
    dock.show("b");
    expect(dock.body().scrollTop).toBe(0);
  });

  it("scrolls only the body, and wraps what it shows", () => {
    for (const selector of [".approval-dock .tool-approval-fields dd", ".approval-dock .tool-diff-body"]) {
      const rules = declarations(dockCss, selector);
      expect(rules).toContain("max-height: none;");
      expect(rules).toContain("overflow: visible;");
      expect(rules).not.toMatch(/max-height: (?!none)/u);
    }
    const code = declarations(dockCss, ".approval-dock code");
    expect(code).toContain("white-space: pre-wrap;");
    expect(code).toContain("overflow-wrap: anywhere;");
    expect(code).not.toContain("nowrap");
    expect(declarations(dockCss, ".approval-dock .tool-diff-path")).toContain("white-space: normal;");
    expect(declarations(dockCss, ".approval-dock-what > span")).not.toContain("nowrap");
  });

  it("gives the conversation card's approval values no scroll of their own", () => {
    const rules = declarations(appCss, ".tool-approval-fields dd");
    expect(rules).not.toContain("max-height");
    expect(rules).not.toContain("overflow: auto");
  });
});
