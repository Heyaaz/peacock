// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const template = readFileSync("src-tauri/src/browser_find.js", "utf8");

type FindResult = { active: number; total: number };

function find(text: string, options: { forward?: boolean; next?: boolean } = {}): FindResult {
  const script = template
    .replace("__TEXT__", () => JSON.stringify(text))
    .replace("__FORWARD__", () => String(options.forward ?? true))
    .replace("__NEXT__", () => String(options.next ?? false));
  return new Function(`return ${script}`)() as FindResult;
}

class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

function installHighlights(): Map<string, FakeHighlight> {
  const registry = new Map<string, FakeHighlight>();
  const view = document.defaultView as unknown as Record<string, unknown>;
  view.CSS = { highlights: registry };
  (globalThis as Record<string, unknown>).Highlight = FakeHighlight;
  view.Highlight = FakeHighlight;
  return registry;
}

function removeHighlights() {
  const view = document.defaultView as unknown as Record<string, unknown>;
  delete view.CSS;
  delete view.Highlight;
  delete (globalThis as Record<string, unknown>).Highlight;
}

beforeEach(() => {
  document.body.innerHTML = "";
  (window as unknown as Record<string, unknown>).__peacockPaneFind = undefined;
});

afterEach(() => {
  removeHighlights();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).checkVisibility;
});

describe("browser find script", () => {
  it("counts matches case-insensitively and ignores script, style and textarea text", () => {
    document.body.innerHTML =
      "<p>Alpha beta</p><p>ALPHA alpha</p><script>alpha</script><style>.alpha{}</style><textarea>alpha</textarea>";
    expect(find("alpha")).toEqual({ active: 1, total: 3 });
  });

  it("reports no matches for unknown or empty queries", () => {
    document.body.innerHTML = "<p>hello</p>";
    expect(find("missing")).toEqual({ active: 0, total: 0 });
    expect(find("")).toEqual({ active: 0, total: 0 });
  });

  it("cycles forward through matches and wraps to the first", () => {
    document.body.innerHTML = "<p>one one</p><p>one</p>";
    expect(find("one")).toEqual({ active: 1, total: 3 });
    expect(find("one", { next: true })).toEqual({ active: 2, total: 3 });
    expect(find("one", { next: true })).toEqual({ active: 3, total: 3 });
    expect(find("one", { next: true })).toEqual({ active: 1, total: 3 });
  });

  it("cycles backward and wraps to the last match", () => {
    document.body.innerHTML = "<p>one one</p><p>one</p>";
    expect(find("one")).toEqual({ active: 1, total: 3 });
    expect(find("one", { forward: false, next: true })).toEqual({ active: 3, total: 3 });
    expect(find("one", { forward: false, next: true })).toEqual({ active: 2, total: 3 });
  });

  it("starts a backward search from the last match", () => {
    document.body.innerHTML = "<p>one one one</p>";
    expect(find("one", { forward: false })).toEqual({ active: 3, total: 3 });
  });

  it("restarts from the first match when the query changes", () => {
    document.body.innerHTML = "<p>one two one two</p>";
    expect(find("one")).toEqual({ active: 1, total: 2 });
    expect(find("one", { next: true })).toEqual({ active: 2, total: 2 });
    expect(find("two", { next: true })).toEqual({ active: 1, total: 2 });
  });

  it("skips elements that are not visible", () => {
    (HTMLElement.prototype as unknown as { checkVisibility: () => boolean }).checkVisibility =
      function (this: HTMLElement) {
        return !this.closest("[hidden]");
      };
    document.body.innerHTML = "<p>visible</p><p hidden>visible</p><div hidden><span>visible</span></div>";
    expect(find("visible")).toEqual({ active: 1, total: 1 });
  });

  it("finds text inside open shadow roots", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = "<span>needle</span>";
    document.body.insertAdjacentHTML("beforeend", "<p>needle</p>");
    expect(find("needle")).toEqual({ active: 1, total: 2 });
  });

  it("registers one highlight range per match when the Highlight API exists", () => {
    const registry = installHighlights();
    document.body.innerHTML = "<p>cat cat</p><p>Cat</p>";
    expect(find("cat")).toEqual({ active: 1, total: 3 });
    expect(registry.get("peacock-find")?.ranges).toHaveLength(3);
    expect(document.getElementById("peacock-find-style")).not.toBeNull();
  });

  it("clears the previous highlight when a later search finds nothing", () => {
    const registry = installHighlights();
    document.body.innerHTML = "<p>cat</p>";
    find("cat");
    expect(registry.has("peacock-find")).toBe(true);
    expect(find("dog")).toEqual({ active: 0, total: 0 });
    expect(registry.has("peacock-find")).toBe(false);
  });

  it("keeps working without the Highlight API", () => {
    removeHighlights();
    document.body.innerHTML = "<p>cat cat</p>";
    expect(find("cat")).toEqual({ active: 1, total: 2 });
    expect(find("cat", { next: true })).toEqual({ active: 2, total: 2 });
  });

  it("remembers the active index on the window for the stop script", () => {
    document.body.innerHTML = "<p>cat cat</p>";
    find("cat");
    find("cat", { next: true });
    const state = (window as unknown as { __peacockPaneFind: { index: number; total: number } })
      .__peacockPaneFind;
    expect(state.index).toBe(1);
    expect(state.total).toBe(2);
  });
});
