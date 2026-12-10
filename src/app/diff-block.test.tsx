/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownBody } from "./transcript-markdown";

const PATCH = [
  "diff --git a/src/app/a.ts b/src/app/a.ts",
  "--- a/src/app/a.ts",
  "+++ b/src/app/a.ts",
  "@@ -3,3 +3,3 @@ function a() {",
  " keep",
  "-old",
  "+new",
  " tail",
].join("\n");

function fence(language: string, body: string): string {
  return `설명입니다.\n\n\`\`\`${language}\n${body}\n\`\`\`\n\n끝`;
}

describe("a fenced diff block in a reply", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  async function mount(markdown: string, streaming = false): Promise<HTMLDivElement> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(MarkdownBody, { streaming, children: markdown }));
    });
    return host;
  }

  it.each(["diff", "patch"])("draws a `%s` fence as a diff: file, counts, tinted rows, hunk header", async (language) => {
    const view = await mount(fence(language, PATCH));
    const block = view.querySelector(".diff-block");
    expect(block).not.toBeNull();
    expect(block?.getAttribute("role")).toBe("group");
    expect(view.querySelector(".diff-block__title")?.textContent).toBe("a.ts");
    expect(view.querySelector(".diff-block__title")?.getAttribute("title")).toBe("src/app/a.ts");
    expect(view.querySelector(".diff-block__added")?.textContent).toBe("+1");
    expect(view.querySelector(".diff-block__removed")?.textContent).toBe("\u22121");
    expect(view.querySelectorAll(".diff-line--add")).toHaveLength(1);
    expect(view.querySelectorAll(".diff-line--del")).toHaveLength(1);
    expect(view.querySelectorAll(".diff-line--context")).toHaveLength(2);
    expect(view.querySelector(".diff-line--hunk code")?.textContent).toBe("@@ -3,3 +3,3 @@ function a() {");
    expect(view.querySelector(".diff-line--add code")?.textContent).toBe("+new");
    expect(view.querySelector(".diff-line--del .diff-line-number")?.textContent).toBe("4");
    // The surrounding prose is still prose, and the plain code block is gone.
    expect(view.textContent).toContain("설명입니다.");
    expect(view.querySelector("pre")).toBeNull();
  });

  it("copies the block's text as written", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const view = await mount(fence("diff", PATCH));
    await act(async () => {
      view.querySelector<HTMLButtonElement>(".code-block-copy")?.click();
    });
    expect(writeText).toHaveBeenCalledWith(PATCH);
  });

  it("folds a long diff and unfolds it on request", async () => {
    const body = ["@@ -1,60 +1,60 @@", ...Array.from({ length: 59 }, (_, index) => `+line ${index}`)].join("\n");
    const view = await mount(fence("diff", body));
    expect(view.querySelectorAll(".diff-line")).toHaveLength(20);
    const more = view.querySelector<HTMLButtonElement>(".tool-diff-more");
    expect(more?.textContent).toBe("40줄 더 보기");
    expect(more?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => more?.click());
    expect(view.querySelectorAll(".diff-line")).toHaveLength(60);
    expect(view.querySelector(".tool-diff-more")?.textContent).toBe("접기");
    expect(view.querySelector(".tool-diff-more")?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => view.querySelector<HTMLButtonElement>(".tool-diff-more")?.click());
    expect(view.querySelectorAll(".diff-line")).toHaveLength(20);
  });

  it("shows a short diff whole, with no fold button", async () => {
    const view = await mount(fence("diff", PATCH));
    expect(view.querySelector(".tool-diff-more")).toBeNull();
  });

  it("names the files of a diff that has several, each under its own header", async () => {
    const two = `${PATCH}\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello`;
    const view = await mount(fence("diff", two));
    expect(view.querySelector(".diff-block__title")?.textContent).toBe("2개 파일");
    const names = [...view.querySelectorAll(".diff-block__file-name")].map((node) => node.textContent);
    expect(names).toEqual(["src/app/a.ts", "new.txt"]);
    expect(view.querySelector(".diff-block__file-status")?.textContent).toBe("새 파일");
  });

  it("draws a diff of bare marked lines with no line numbers", async () => {
    const view = await mount(fence("diff", "-const a = 1;\n+const a = 2;"));
    expect(view.querySelector(".diff-block")?.className).toContain("diff-block--plain");
    expect(view.querySelector(".diff-block__title")?.textContent).toBe("diff");
    expect(view.querySelectorAll(".diff-line--add, .diff-line--del")).toHaveLength(2);
  });

  it("draws a diff that is still streaming from whatever has arrived", async () => {
    const view = await mount(`\`\`\`diff\n${PATCH.split("\n").slice(0, 6).join("\n")}`, true);
    expect(view.querySelector(".diff-block")).not.toBeNull();
    expect(view.querySelector(".diff-line--del")).not.toBeNull();
  });

  it("leaves other fences, and a diff fence that holds no diff, as the plain code block", async () => {
    const ts = await mount(fence("ts", "const a = 1;"));
    expect(ts.querySelector(".diff-block")).toBeNull();
    expect(ts.querySelector(".code-block pre")).not.toBeNull();
    act(() => root?.unmount());
    ts.remove();

    const empty = await mount("```diff\n\n```");
    expect(empty.querySelector(".diff-block")).toBeNull();
    expect(empty.querySelector(".code-block pre")).not.toBeNull();
  });
});
