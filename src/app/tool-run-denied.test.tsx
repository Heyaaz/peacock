/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolActivity } from "../backend/types";
import { ToolRunBlockView } from "./transcript-tool-run";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = () => undefined;

function tool(id: string, status: ToolActivity["status"]): ToolActivity {
  return {
    id,
    sessionId: "s-1",
    kind: "tool",
    name: "bash",
    description: `run ${id}`,
    status,
    createdAt: "10:01",
  } as ToolActivity;
}

describe("a collapsed tool run with refused calls", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  async function summaryOf(items: ToolActivity[]): Promise<string> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(ToolRunBlockView, {
          items,
          toolViewMode: "basic",
          thoughtsExpanded: false,
          onResolveTool: noop,
          onReadArtifact: noop,
        } as never),
      );
    });
    // A run that needs a look starts open; the person folds it by hand, and the summary keeps the count.
    await act(async () => host!.querySelector<HTMLButtonElement>(".tool-run-collapse")!.click());
    return host.querySelector(".tool-run-summary")?.textContent ?? "";
  }

  it("says how many were refused, not that they failed", async () => {
    const text = await summaryOf([tool("t1", "completed"), tool("t2", "denied"), tool("t3", "denied")]);
    expect(text).toContain("거절 2개");
    expect(text).not.toContain("실패");
  });

  it("says both, each by its own count, when a run had both", async () => {
    const text = await summaryOf([tool("t1", "failed"), tool("t2", "denied")]);
    expect(text).toContain("실패 1개");
    expect(text).toContain("거절 1개");
  });
});

describe("refusal colors in the stylesheet", () => {
  const css = readFileSync("src/App.css", "utf8");
  const body = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`^${escaped} \\{([^}]*)\\}`, "mu").exec(css)?.[1] ?? "";
  };

  it("keeps red for failures only: a refusal is calm in the fold row and the work-card dot", () => {
    expect(body(".turn-fold-failed")).toMatch(/color: var\(--danger\)/u);
    expect(body(".turn-fold-denied")).toMatch(/color: var\(--text-secondary\)/u);
    expect(body(".subagent-state--failed")).toMatch(/background: var\(--danger\)/u);
    expect(body(".subagent-state--denied")).toMatch(/background: var\(--text-tertiary\)/u);
  });
});
