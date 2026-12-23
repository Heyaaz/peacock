/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { filePathFromHref, OpenFileLinkContext, pathInWorkspace, resolveLinkedFile } from "./markdown-link";
import { MarkdownBody } from "./transcript-markdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function click(markdown: string, open: ((path: string) => void) | null): MouseEvent {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(OpenFileLinkContext.Provider, { value: open }, createElement(MarkdownBody, null, markdown)),
    ),
  );
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  host.querySelector("a")!.dispatchEvent(event);
  return event;
}

describe("markdown file links", () => {
  it("opens a relative document link in the viewer instead of navigating the app", () => {
    const open = vi.fn();
    const event = click("[plan](mungtelmoa_app/docs/WEBVIEW_MIGRATION_PLAN.md)", open);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("mungtelmoa_app/docs/WEBVIEW_MIGRATION_PLAN.md");
  });

  it("does not navigate when no viewer is available", () => {
    expect(click("[plan](docs/a.md)", null).defaultPrevented).toBe(true);
  });

  it("keeps a bare file name with a line number", () => {
    const open = vi.fn();
    click("[a](main.ts:12)", open);
    expect(open).toHaveBeenCalledWith("main.ts");
  });

  it("leaves web links to the external link handler", () => {
    const open = vi.fn();
    expect(click("[web](https://example.com/a.md)", open).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("reads the path out of an href", () => {
    expect(filePathFromHref("docs/%ED%95%9C%20a.md#L12")).toBe("docs/한 a.md");
    expect(filePathFromHref("/Users/me/a.ts:3:4")).toBe("/Users/me/a.ts");
    expect(filePathFromHref("file:///Users/me/a.ts")).toBe("/Users/me/a.ts");
    for (const href of ["#top", "//example.com/a", "mailto:a@b.c", "https://example.com", "", undefined])
      expect(filePathFromHref(href)).toBeUndefined();
  });

  it("resolves links against the folder they appear in", () => {
    expect(resolveLinkedFile("../b.md", "/repo/docs/")).toBe("/repo/b.md");
    expect(resolveLinkedFile("../b.md", "docs/")).toBe("b.md");
    expect(resolveLinkedFile("b.md", "")).toBe("b.md");
    expect(pathInWorkspace("./docs/a.md", "/repo")).toBe("docs/a.md");
    expect(pathInWorkspace("/repo/docs/a.md", "/repo")).toBe("docs/a.md");
  });
});
