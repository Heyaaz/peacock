/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolViewMode } from "../../shared/agent-contract";
import type { TranscriptItem } from "../backend/types";
import { ToolRunBlockView } from "./transcript-tool-run";
import { TranscriptItemView } from "./transcript-item-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

const noop = () => undefined;

function tool(overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "tool-1",
    sessionId: "session-1",
    kind: "tool",
    name: "bash",
    description: "Run the retry test",
    status: "completed",
    createdAt: "10:01",
    ...overrides,
  };
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
});

async function renderRun(
  items: ToolItem[],
  toolViewMode: ToolViewMode = "reader",
): Promise<HTMLDivElement> {
  const element = document.createElement("div");
  host = element;
  document.body.append(element);
  root = createRoot(element);
  await act(async () => {
    root!.render(
      createElement(ToolRunBlockView, {
        items,
        toolViewMode,
        thoughtsExpanded: false,
        onResolveTool: noop,
        onReadArtifact: noop,
      } as never),
    );
  });
  return element;
}

async function click(element: Element | null): Promise<void> {
  if (!(element instanceof HTMLElement)) throw new Error("missing element");
  await act(async () => element.click());
}

describe("reader tool rows", () => {
  it("shows an edit as one compact row with its target and change counts", async () => {
    const run = await renderRun([
      tool({
        name: "edit",
        description: "Edit src/retry.ts",
        targetPath: "src/retry.ts",
        diff: "--- a/src/retry.ts\n+++ b/src/retry.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+another",
      }),
    ]);
    const row = run.querySelector(".reader-tool-row");
    expect(row).not.toBeNull();
    expect(run.querySelector(".tool-card")).toBeNull();
    expect(row?.textContent).toContain("편집");
    expect(row?.textContent).toContain("+2");
    expect(row?.textContent).toContain("−1");
    expect(row?.textContent).toContain("src/retry.ts");
    expect(row?.getAttribute("aria-expanded")).toBe("false");
  });

  it("unfolds an edit's diff in place, without opening a second tool row", async () => {
    const run = await renderRun([
      tool({
        name: "edit",
        targetPath: "src/retry.ts",
        diff: "--- a/src/retry.ts\n+++ b/src/retry.ts\n@@ -1,1 +1,2 @@\n-old\n+new",
      }),
    ]);
    await click(run.querySelector(".reader-tool-row"));
    expect(run.querySelector(".reader-tool-row")?.getAttribute("aria-expanded")).toBe("true");
    expect(run.querySelector(".reader-tool-detail .tool-diff")).not.toBeNull();
    expect(run.querySelectorAll(".reader-tool-row")).toHaveLength(1);
    expect(run.querySelector(".tool-card")).toBeNull();
  });

  it("keeps a shell result behind the same row", async () => {
    const run = await renderRun([
      tool({
        name: "bash",
        command: JSON.stringify({ command: "bun test retry.test.ts" }),
        output: "3 passed",
      }),
    ]);
    const row = run.querySelector(".reader-tool-row");
    expect(row?.textContent).toContain("Bash");
    expect(row?.textContent).toContain("bun test retry.test.ts");
    expect(run.querySelector(".reader-tool-result")).toBeNull();
    await click(row);
    expect(run.querySelector(".reader-tool-result")?.textContent).toContain("3 passed");
  });

  it("opens the full card for a failure instead of hiding it in a row", async () => {
    const run = await renderRun([tool({ status: "failed", output: "1 failed" })]);
    expect(run.querySelector(".reader-tool-row")).toBeNull();
    expect(run.querySelector(".tool-card")).not.toBeNull();
  });

  it("opens the full card while an approval is waiting", async () => {
    const run = await renderRun([
      tool({
        name: "bash",
        status: "approval-required",
        command: JSON.stringify({ command: "bun test" }),
        permissionOptions: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "reject", kind: "reject_once", name: "Reject" },
        ],
      }),
    ]);
    expect(run.querySelector(".reader-tool-row")).toBeNull();
    expect(run.querySelector(".tool-card--approval")).not.toBeNull();
  });

  it("keeps an artifact call's full card, so its links stay reachable", async () => {
    const run = await renderRun([
      tool({ name: "read", status: "completed", outputArtifactId: "artifact-1" }),
    ]);
    expect(run.querySelector(".reader-tool-row")).toBeNull();
    expect(run.querySelector(".tool-card")).not.toBeNull();
  });

  it("keeps the reveal id each call had as a tool card", async () => {
    const run = await renderRun([tool({ id: "call-1" })]);
    expect(run.querySelector("#transcript-call-1")).not.toBeNull();
  });
});

describe("reader reasoning rows", () => {
  async function renderThought(
    readerThoughts = true,
    thoughtsExpanded = false,
  ): Promise<HTMLDivElement> {
    const element = document.createElement("div");
    host = element;
    document.body.append(element);
    root = createRoot(element);
    await act(async () => {
      root!.render(
        createElement(TranscriptItemView, {
          item: {
            id: "thought-1",
            sessionId: "session-1",
            kind: "thought",
            content: "Check the retry timer first.",
            createdAt: "10:00",
            streaming: false,
            durationMs: 1_200,
          },
          thoughtsExpanded,
          readerThoughts,
          onResolveTool: noop,
          onReadArtifact: noop,
        } as never),
      );
    });
    return element;
  }

  it("is one compact row while the window's reasoning preference is closed", async () => {
    const view = await renderThought();
    expect(view.querySelector(".thought-card--reader")).not.toBeNull();
    expect(view.querySelector(".thought-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(view.querySelector(".thought-content")).toBeNull();
  });

  it("opens its reasoning when the window-wide preference is open", async () => {
    const view = await renderThought(true, true);
    expect(view.querySelector(".thought-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(view.querySelector(".thought-content")?.textContent).toContain(
      "Check the retry timer first.",
    );
  });

  it("keeps the full thought card outside reader density", async () => {
    const view = await renderThought(false);
    expect(view.querySelector(".thought-card--reader")).toBeNull();
    expect(view.querySelector(".thought-card header strong")).not.toBeNull();
  });
});
