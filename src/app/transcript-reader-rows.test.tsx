/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { getLanguage, setLanguageMode } from "../i18n";
import * as summaries from "../transcript-utils";
import { ToolRunBlockView } from "./transcript-tool-run";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

const noop = (): void => undefined;
const tool = (index: number, overrides: Partial<ToolItem> = {}): ToolItem => ({
  id: `tool-${index}`,
  sessionId: "session-1",
  kind: "tool",
  name: "bash",
  description: `Run ${index}`,
  status: "completed",
  createdAt: "10:01",
  ...overrides,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const render = (items: ToolItem[]): void =>
  act(() =>
    root.render(
      createElement(ToolRunBlockView, {
        items,
        toolViewMode: "reader",
        thoughtsExpanded: false,
        onResolveTool: noop,
        onReadArtifact: noop,
      } as never),
    ),
  );

it("works out only the tool row that changed", () => {
  const work = vi.spyOn(summaries, "readerToolSummary");
  const items = [tool(1), tool(2), tool(3, { status: "running" })];
  render(items);
  work.mockClear();
  render(items);
  expect(work).not.toHaveBeenCalled();
  const added = tool(4);
  render([...items, added]);
  expect(work.mock.calls.map(([item]) => item.id)).toEqual(["tool-4"]);
  work.mockClear();
  render([items[0]!, items[1]!, tool(3, { durationMs: 1200 }), added]);
  expect(work.mock.calls.map(([item]) => item.id)).toEqual(["tool-3"]);
  expect(host.textContent).toContain("1.2s");
});

it("changes the words of every row when the language changes", () => {
  const language = getLanguage();
  const items = [tool(1, { status: "failed" })];
  render(items);
  const before = host.textContent;
  act(() => setLanguageMode(language === "ko" ? "en" : "ko"));
  expect(host.textContent).not.toBe(before);
  act(() => setLanguageMode(language));
  expect(host.textContent).toBe(before);
});
