/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileViewerPane, type FileViewerSource } from "./file-viewer-pane";
import { DocumentImageContext, MarkdownDocument, documentUrlTransform, splitFrontMatter } from "./markdown-document";
import { OpenFileLinkContext } from "./markdown-link";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function draw(
  text: string,
  { load = null, open = null }: {
    load?: ((path: string) => Promise<string>) | null;
    open?: ((path: string) => void) | null;
  } = {},
): Promise<HTMLElement> {
  vi.stubGlobal("IntersectionObserver", undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(
        OpenFileLinkContext.Provider,
        { value: open },
        createElement(DocumentImageContext.Provider, { value: load }, createElement(MarkdownDocument, { text })),
      ),
    );
  });
  return host;
}

describe("a Markdown file drawn as a document", () => {
  it("has the class the tables, lists, quotes and code blocks are styled by", async () => {
    const view = await draw("| a | b |\n|---|--:|\n| 1 | 2 |\n\n- [x] done");
    const body = view.querySelector(".markdown-body.markdown-document")!;
    expect(body.querySelector(".md-table > table td:last-child")?.getAttribute("style")).toContain("right");
    expect(body.querySelector<HTMLInputElement>("li.task-list-item > input")?.checked).toBe(true);
  });

  it("draws the HTML a README is written in", async () => {
    const view = await draw(
      '<h1 align="center">Themis</h1>\n\n<table><tr><td><strong>one</strong><br><sub>two</sub></td></tr></table>\n\n<details><summary>more</summary>\n\n**inside**\n\n</details>',
    );
    expect(view.querySelector("h1")?.getAttribute("align")).toBe("center");
    expect(view.querySelector("td sub")?.textContent).toBe("two");
    expect(view.querySelector("details strong")?.textContent).toBe("inside");
    expect(view.textContent).not.toContain("<");
  });

  it("drops what could run or reach out: scripts, handlers, frames, forms, styles and script links", async () => {
    const view = await draw(
      [
        "<script>window.bad = 1</script>",
        '<img src="data:image/png;base64,AA==" onerror="window.bad = 2">',
        '<iframe src="https://example.com"></iframe><object data="x"></object><form action="https://example.com"><button>go</button></form>',
        '<p style="position:fixed" onclick="window.bad = 3">text</p>',
        '<a href="javascript:window.bad=4">link</a>',
        '<svg onload="window.bad = 5"></svg><style>body{display:none}</style>',
      ].join("\n\n"),
    );
    expect(view.querySelector("script, iframe, object, form, button, svg, style")).toBeNull();
    expect(view.querySelector("[onerror], [onclick], [onload]")).toBeNull();
    expect(view.querySelector("p[style]")).toBeNull();
    expect(view.querySelector("a")?.getAttribute("href") ?? "").not.toContain("javascript");
  });

  it("lets only pictures through as data addresses", () => {
    expect(documentUrlTransform("data:image/png;base64,AA==", "src")).toBe("data:image/png;base64,AA==");
    expect(documentUrlTransform("data:text/html,x", "src")).toBe("");
    expect(documentUrlTransform("data:image/png;base64,AA==", "href")).toBe("");
  });

  it("keeps an id in the document from taking the place of one of the app's", async () => {
    const view = await draw('<a id="root"></a>\n\n# Root');
    expect([...view.querySelectorAll("[id]")].map((node) => node.id)).toEqual(["user-content-root", "user-content-root"]);
  });

  it("still opens a linked file, with a line number too", async () => {
    const open = vi.fn();
    const view = await draw("[a](docs/usage.md) [b](app.ts:12)", { open });
    for (const link of view.querySelectorAll("a")) await act(async () => link.click());
    expect(open.mock.calls).toEqual([["docs/usage.md"], ["app.ts"]]);
  });

  it("goes to a heading from a link in the same document, repeated and Korean headings too", async () => {
    const seen: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      seen.push(this.id);
    });
    const view = await draw("[1](#설치-방법) [2](#same-1) [3](#none)\n\n## 설치 방법!\n\n## Same\n\n## Same");
    for (const link of view.querySelectorAll("a")) await act(async () => link.click());
    expect(seen).toEqual(["user-content-설치-방법", "user-content-same-1"]);
  });

  it("goes to a footnote and back", async () => {
    const seen: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      seen.push(this.id);
    });
    const view = await draw("text[^1]\n\n[^1]: note");
    for (const link of view.querySelectorAll("a")) await act(async () => link.click());
    expect(seen).toEqual(["user-content-fn-1", "user-content-fnref-1"]);
  });

  it("marks a note box, and leaves an ordinary quote alone", async () => {
    const view = await draw("> [!WARNING]\n> careful\n\n> [!OTHER] plain");
    const [alert, quote] = view.querySelectorAll("blockquote");
    expect(alert?.className).toBe("md-alert md-alert--warning");
    expect(alert?.textContent?.replace(/\s+/gu, " ").trim()).toBe("Warning careful");
    expect(quote?.className).toBe("");
    expect(quote?.textContent).toContain("[!OTHER] plain");
  });
});

describe("the front matter of a document", () => {
  it("is shown as YAML instead of a rule and a heading", async () => {
    const view = await draw("---\nname: skill\ndescription: x\n---\n\n# Title");
    expect(view.querySelector(".code-block-lang")?.textContent).toBe("yaml");
    expect(view.querySelector("pre")?.textContent).toBe("name: skill\ndescription: x");
    expect(view.querySelector("h2")).toBeNull();
    expect(view.querySelector("h1")?.textContent).toBe("Title");
  });

  it("is not made out of a document that only starts with a rule", () => {
    expect(splitFrontMatter("---\nplain text\n---\nrest")).toEqual({ body: "---\nplain text\n---\nrest" });
    expect(splitFrontMatter("# a\n---\nb: c\n---\n")).toEqual({ body: "# a\n---\nb: c\n---\n" });
  });
});

describe("the pictures of a document", () => {
  it("are read from beside the document", async () => {
    const load = vi.fn(async () => "data:image/png;base64,AA==");
    const view = await draw('![shot](media/a.png)\n\n<img src="b.gif?v=2" width="64" alt="b">', { load });
    expect(load.mock.calls).toEqual([["media/a.png"], ["b.gif"]]);
    const images = view.querySelectorAll("img");
    expect(images[0]?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(images[1]?.getAttribute("width")).toBe("64");
  });

  it("are not fetched from the network, and never read a file that is not a picture", async () => {
    const load = vi.fn(async () => "data:image/png;base64,AA==");
    const view = await draw("![badge](https://example.com/a.png) ![key](/Users/me/.ssh/id_rsa)", { load });
    expect(load).not.toHaveBeenCalled();
    expect(view.querySelector("img")).toBeNull();
    expect(view.textContent).toContain("외부 이미지: badge");
  });

  it("say so when they cannot be read", async () => {
    const view = await draw("![shot](a.png)", { load: async () => Promise.reject(new Error("gone")) });
    expect(view.textContent).toContain("이미지를 불러오지 못했습니다: shot");
  });

  it("wait until they are near the screen", async () => {
    let notify: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
    const load = vi.fn(async () => "data:image/png;base64,AA==");
    await draw("");
    act(() => root?.unmount());
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof notify) {
          notify = callback;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(DocumentImageContext.Provider, { value: load }, createElement(MarkdownDocument, { text: "![a](a.png)" })),
      );
    });
    expect(load).not.toHaveBeenCalled();
    await act(async () => notify?.([{ isIntersecting: true }]));
    expect(load).toHaveBeenCalledExactlyOnceWith("a.png");
    expect(host.querySelector("img")).not.toBeNull();
  });

  it("are looked up from the folder of the open file in the file viewer", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const readFile = vi.fn(async (path: string) =>
      path.endsWith(".md")
        ? { path, name: path, kind: "markdown", size: 1, text: "![a](../media/a.png)" }
        : { path, name: path, kind: "image", size: 1, dataUrl: "data:image/png;base64,AA==" },
    );
    const source = {
      rootLabel: "themis",
      listFiles: async () => ({ directory: "", entries: [] }),
      readFile,
    } as unknown as FileViewerSource;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(FileViewerPane, { source, initialFilePath: "docs/guide/a.md", onClose: () => undefined }));
    });
    expect(readFile.mock.calls.map(([path]) => path)).toEqual(["docs/guide/a.md", "docs/media/a.png"]);
    expect(host.querySelector(".file-pane__md-preview img")).not.toBeNull();
  });
});
