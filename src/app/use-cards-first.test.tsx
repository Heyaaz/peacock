/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResizableSidePanel } from "./resizable-split";
import { hasArrivedCard, useCardsFirst, useCoveringPanels, waitingCardIds } from "./use-cards-first";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("which cards wait", () => {
  it("names approvals and questions apart, so equal ids of the two do not meet", () => {
    expect(waitingCardIds([{ id: "a" }], [{ id: "a" }, { id: "b" }])).toEqual([
      "approval:a",
      "question:a",
      "question:b",
    ]);
    expect(waitingCardIds([], [])).toEqual([]);
  });
});

describe("whether a card has arrived", () => {
  it("is a card waiting now that was not when the session was last looked at", () => {
    expect(hasArrivedCard(new Set(["approval:a"]), new Set(["approval:a", "approval:b"]))).toBe(true);
    expect(hasArrivedCard(new Set(["approval:a"]), new Set(["approval:a"]))).toBe(false);
  });

  it("is not a card that went away", () => {
    expect(hasArrivedCard(new Set(["approval:a", "approval:b"]), new Set(["approval:a"]))).toBe(false);
    expect(hasArrivedCard(new Set(["approval:a"]), new Set())).toBe(false);
  });

  it("takes everything waiting in a session not looked at yet as arrived", () => {
    expect(hasArrivedCard(undefined, new Set(["approval:a"]))).toBe(true);
    expect(hasArrivedCard(undefined, new Set())).toBe(false);
  });
});

describe("closing the panel that covers the conversation", () => {
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  interface Props {
    sessionId: string | undefined;
    waiting: string[];
    covers: boolean;
  }

  function mount(initial: Props) {
    const close = vi.fn();
    const seen: { cardWaiting: boolean }[] = [];
    function Probe(props: Props) {
      seen.push(useCardsFirst({ ...props, close }));
      return null;
    }
    root = createRoot(document.createElement("div"));
    const render = (props: Props) =>
      act(async () => {
        root!.render(createElement(Probe, props));
      });
    return { close, seen, render, start: () => render(initial) };
  }

  it("closes it once when a card starts waiting", async () => {
    const view = mount({ sessionId: "s", waiting: [], covers: true });
    await view.start();
    expect(view.close).not.toHaveBeenCalled();
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
  });

  it("does not close it again for the same card, however often it renders", async () => {
    const view = mount({ sessionId: "s", waiting: [], covers: true });
    await view.start();
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
  });

  it("leaves the panel alone when the person opens it again, until another card arrives", async () => {
    const view = mount({ sessionId: "s", waiting: [], covers: true });
    await view.start();
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: false });
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
    await view.render({ sessionId: "s", waiting: ["approval:a", "question:q"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(2);
  });

  it("does not close it when a card goes away", async () => {
    const view = mount({ sessionId: "s", waiting: ["approval:a", "question:q"], covers: false });
    await view.start();
    await view.render({ sessionId: "s", waiting: ["question:q"], covers: true });
    expect(view.close).not.toHaveBeenCalled();
  });

  it("does nothing beside the conversation, and a card that came then is not new when it narrows", async () => {
    const view = mount({ sessionId: "s", waiting: [], covers: false });
    await view.start();
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: false });
    expect(view.close).not.toHaveBeenCalled();
    await view.render({ sessionId: "s", waiting: ["approval:a"], covers: true });
    expect(view.close).not.toHaveBeenCalled();
  });

  it("tells each session's cards apart: one still waiting when the person comes back is not new", async () => {
    const view = mount({ sessionId: "a", waiting: ["approval:x"], covers: false });
    await view.start();
    await view.render({ sessionId: "b", waiting: [], covers: true });
    expect(view.close).not.toHaveBeenCalled();
    await view.render({ sessionId: "a", waiting: ["approval:x"], covers: true });
    expect(view.close).not.toHaveBeenCalled();
    await view.render({ sessionId: "a", waiting: ["approval:x", "approval:y"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
  });

  it("closes it for a session with a card already waiting that the person had not looked at", async () => {
    const view = mount({ sessionId: "a", waiting: [], covers: true });
    await view.start();
    await view.render({ sessionId: "b", waiting: ["approval:z"], covers: true });
    expect(view.close).toHaveBeenCalledTimes(1);
  });

  it("does nothing with no session", async () => {
    const view = mount({ sessionId: undefined, waiting: ["approval:a"], covers: true });
    await view.start();
    expect(view.close).not.toHaveBeenCalled();
  });

  it("says whether a card waits, for anything that would open a panel by itself", async () => {
    const view = mount({ sessionId: "s", waiting: [], covers: false });
    await view.start();
    expect(view.seen.at(-1)).toEqual({ cardWaiting: false });
    await view.render({ sessionId: "s", waiting: ["question:q"], covers: false });
    expect(view.seen.at(-1)).toEqual({ cardWaiting: true });
  });
});

describe("the side panels that cover the conversation, with a card arriving", () => {
  let root: Root | undefined;
  let controls: { openBrowser(): void; openInspector(): void; openLauncher(): void; openFiles(): void };
  let clientWidth: PropertyDescriptor | undefined;

  beforeEach(() => {
    clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  });
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    window.localStorage.clear();
    if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  });

  function Shell({ waiting, held = false }: { waiting: string[]; held?: boolean }) {
    const [browser, setBrowser] = useState(true);
    const [inspector, setInspector] = useState(true);
    const [launcher, setLauncher] = useState(false);
    const [files, setFiles] = useState(false);
    const { onBrowserCovers, onInspectorCovers, onLauncherCovers, onFilesCovers } = useCoveringPanels({
      sessionId: "s",
      waiting,
      closeBrowser: () => setBrowser(false),
      closeInspector: () => setInspector(false),
      closeLauncher: () => setLauncher(false),
      closeFiles: () => setFiles(false),
      browserHeld: held,
    });
    useEffect(() => {
      controls = {
        openBrowser: () => setBrowser(true),
        openInspector: () => setInspector(true),
        openLauncher: () => setLauncher(true),
        openFiles: () => setFiles(true),
      };
    });
    return (
      <div className="row">
        {browser && (
          <ResizableSidePanel kind="browser" onOverlayChange={onBrowserCovers}>
            <i className="browser" />
          </ResizableSidePanel>
        )}
        {inspector && (
          <ResizableSidePanel kind="inspector" onOverlayChange={onInspectorCovers}>
            <i className="inspector" />
          </ResizableSidePanel>
        )}
        {launcher && (
          <ResizableSidePanel kind="launcher" onOverlayChange={onLauncherCovers}>
            <i className="launcher" />
          </ResizableSidePanel>
        )}
        {files && (
          <ResizableSidePanel kind="files" onOverlayChange={onFilesCovers}>
            <i className="files" />
          </ResizableSidePanel>
        )}
      </div>
    );
  }

  async function mount(room: number) {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => room });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = (waiting: string[], held = false) =>
      act(async () => {
        root!.render(createElement(Shell, { waiting, held }));
      });
    await render([]);
    return {
      render,
      open: () => [...container.querySelectorAll(".side-panel-slot > i")].map((node) => node.className),
    };
  }

  it("closes the panels, once, when a card arrives on a window too narrow for them", async () => {
    const { render, open } = await mount(700);
    expect(open()).toEqual(["browser", "inspector"]);
    await render(["approval:a"]);
    expect(open()).toEqual([]);
    await act(async () => controls.openBrowser());
    expect(open()).toEqual(["browser"]);
    await render(["approval:a"]);
    expect(open()).toEqual(["browser"]);
    await render(["approval:a", "question:q"]);
    expect(open()).toEqual([]);
  });

  it("keeps a held browser open for a card, and closes it once when the hold lets go with the card waiting", async () => {
    const { render, open } = await mount(700);
    await render([], true);
    await render(["approval:a"], true);
    expect(open()).toEqual(["browser"]);
    await render(["approval:a"], true);
    expect(open()).toEqual(["browser"]);
    await render(["approval:a"], false);
    expect(open()).toEqual([]);
    await act(async () => controls.openBrowser());
    await render(["approval:a"], false);
    expect(open()).toEqual(["browser"]);
  });

  it("leaves a browser the person opened over a card alone when a hold lets go", async () => {
    const { render, open } = await mount(700);
    await render(["approval:a"]);
    expect(open()).toEqual([]);
    await act(async () => controls.openBrowser());
    await render(["approval:a"], true);
    await render(["approval:a"], false);
    expect(open()).toEqual(["browser"]);
  });

  it("leaves the browser open when the card that came during the hold was answered before it let go", async () => {
    const { render, open } = await mount(700);
    await render([], true);
    await render(["approval:a"], true);
    expect(open()).toEqual(["browser"]);
    await render([], true);
    await render([], false);
    expect(open()).toEqual(["browser"]);
  });

  it("leaves the browser open when a hold lets go with no card waiting", async () => {
    const { render, open } = await mount(700);
    await render([], true);
    await render([], false);
    expect(open()).toEqual(["browser", "inspector"]);
  });

  it("leaves the panels alone when there is room for the conversation beside them", async () => {
    const { render, open } = await mount(1400);
    await render(["approval:a"]);
    expect(open()).toEqual(["browser", "inspector"]);
  });

  it("closes the list of panels like any other panel that covers the conversation", async () => {
    const { render, open } = await mount(700);
    await render(["approval:a"]);
    expect(open()).toEqual([]);
    await act(async () => controls.openLauncher());
    expect(open()).toEqual(["launcher"]);
    await render(["approval:a"]);
    expect(open()).toEqual(["launcher"]);
    await render(["approval:a", "question:q"]);
    expect(open()).toEqual([]);
  });

  it("closes the file viewer too when it covers the conversation, and leaves it alone beside it", async () => {
    const narrow = await mount(700);
    await narrow.render(["approval:a"]);
    await act(async () => controls.openFiles());
    expect(narrow.open()).toEqual(["files"]);
    await narrow.render(["approval:a", "question:q"]);
    expect(narrow.open()).toEqual([]);
    act(() => root?.unmount());
    const wide = await mount(1600);
    await act(async () => controls.openFiles());
    await wide.render(["approval:a"]);
    expect(wide.open()).toContain("files");
  });

  it("leaves the list of panels alone when there is room for the conversation beside it", async () => {
    const { render, open } = await mount(1400);
    await act(async () => controls.openLauncher());
    await render(["approval:a"]);
    expect(open()).toEqual(["browser", "inspector", "launcher"]);
  });

  it("closes a panel that is opened later and covers when the next card arrives", async () => {
    const { render, open } = await mount(700);
    await render(["approval:a"]);
    expect(open()).toEqual([]);
    await act(async () => controls.openInspector());
    expect(open()).toEqual(["inspector"]);
    await render(["approval:a", "approval:b"]);
    expect(open()).toEqual([]);
  });
});
