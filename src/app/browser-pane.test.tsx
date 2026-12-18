/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPaneState } from "../../shared/mesh-ipc";
import { BROWSER_FIT_WIDTH, BrowserPane, browserFitZoom } from "./browser-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PANE = "test-pane";

let root: Root | undefined;
let listener: ((state: BrowserPaneState) => void) | undefined;
let bridge: {
  show: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  command: ReturnType<typeof vi.fn>;
  onState: (next: (state: BrowserPaneState) => void) => () => void;
};

beforeEach(() => {
  listener = undefined;
  bridge = {
    show: vi.fn(async () => undefined),
    hide: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    command: vi.fn(async () => undefined),
    onState: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };
  (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = { browserPane: bridge };
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe(): void {}
    disconnect(): void {}
    unobserve(): void {}
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
});

async function render(initialUrl = "https://a.test/"): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(BrowserPane, { paneId: PANE, initialUrl, onClose: vi.fn() }));
  });
  return container;
}

function pageState(overrides: Partial<BrowserPaneState> = {}): void {
  act(() =>
    listener?.({
      id: PANE,
      url: "https://a.test/",
      title: "A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      ...overrides,
    }),
  );
}

const address = (container: HTMLElement): HTMLInputElement =>
  container.querySelector<HTMLInputElement>('input[aria-label="브라우저 주소"]')!;

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(container: HTMLElement): Promise<void> {
  await act(async () => {
    container
      .querySelector(".browser-pane__address")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function press(input: HTMLInputElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    input.dispatchEvent(event);
  });
  return event;
}

const commands = (): unknown[] => bridge.command.mock.calls.map((call) => call[1]);

describe("the browser pane's address bar", () => {
  it("follows the page until the person types, and then leaves what they typed alone", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    expect(address(container).value).toBe("https://a.test/one");

    await type(address(container), "react hoo");
    pageState({ url: "https://a.test/one", title: "One", loading: true });
    pageState({ url: "https://a.test/one", title: "One", loading: false });
    expect(address(container).value).toBe("react hoo");
  });

  it("puts the page's address back on Escape", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    await type(address(container), "something else");

    const escape = press(address(container), "Escape");
    expect(escape.defaultPrevented).toBe(true);
    expect(address(container).value).toBe("https://a.test/one");
    pageState({ url: "https://a.test/two" });
    expect(address(container).value).toBe("https://a.test/two");
  });

  it("leaves a draft being composed alone when an input method is cancelled with Escape", async () => {
    const container = await render();
    await type(address(container), "한");
    press(address(container), "Escape", { isComposing: true });
    expect(address(container).value).toBe("한");
  });

  it("keeps a draft being typed when the page goes somewhere else", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    const input = address(container);
    await act(async () => input.focus());
    await type(input, "abc");
    pageState({ url: "https://a.test/two" });
    expect(input.value).toBe("abc");
  });

  it("drops a draft the person has left once the page goes somewhere else, not before", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    const input = address(container);
    await act(async () => input.focus());
    await type(input, "abc");
    await act(async () => input.blur());
    pageState({ url: "https://a.test/one", title: "One", loading: true });
    expect(input.value).toBe("abc");

    pageState({ url: "http://b.test/" });
    expect(input.value).toBe("http://b.test/");
    expect(container.querySelector('.browser-pane__address [role="img"]')).toBeNull();
  });

  it("selects the whole address when the bar is focused, to be typed over", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    const input = address(container);
    await act(async () => input.focus());
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("https://a.test/one".length);
  });

  it("keeps the whole address selected when the bar is focused by a click, which ends in a mouseup", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one" });
    const input = address(container);
    const mouse = (type: "mousedown" | "mouseup"): MouseEvent => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true });
      act(() => {
        input.dispatchEvent(event);
      });
      return event;
    };

    mouse("mousedown");
    await act(async () => input.focus());
    expect(mouse("mouseup").defaultPrevented).toBe(true);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("https://a.test/one".length);
    mouse("mousedown");
    expect(mouse("mouseup").defaultPrevented).toBe(false);
  });

  it("goes to what was typed on Enter, shows it, and hands the keys to the page", async () => {
    const container = await render();
    pageState();
    const input = address(container);
    await act(async () => input.focus());
    await type(input, "react hooks");
    await submit(container);

    expect(commands()).toEqual([
      { kind: "navigate", url: "https://www.google.com/search?q=react%20hooks" },
      { kind: "focus", on: "page" },
    ]);
    expect(document.activeElement).not.toBe(input);
    expect(address(container).value).toBe("https://www.google.com/search?q=react%20hooks");
    pageState({ url: "https://www.google.com/search?q=react+hooks" });
    expect(address(container).value).toBe("https://www.google.com/search?q=react+hooks");
  });

  it("does nothing on Enter when nothing is typed", async () => {
    const container = await render();
    pageState();
    await type(address(container), "   ");
    await submit(container);
    expect(bridge.command).not.toHaveBeenCalled();
  });

  it("follows the page again after back, forward or reload, which leave a draft behind", async () => {
    const container = await render();
    pageState({ url: "https://a.test/one", canGoBack: true });
    await type(address(container), "half typed");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="뒤로"]')!.click();
    });
    expect(commands()).toEqual([{ kind: "back" }]);
    expect(address(container).value).toBe("https://a.test/one");
  });

  it("shows a lock for an https page and a globe for any other", async () => {
    const container = await render();
    const lock = (): Element | null => container.querySelector('.browser-pane__address [role="img"]');
    pageState({ url: "https://a.test/" });
    expect(lock()?.getAttribute("aria-label")).toBe("https 보안 연결");
    pageState({ url: "http://localhost:5173/" });
    expect(lock()).toBeNull();
    expect(container.querySelector(".browser-pane__address svg")).not.toBeNull();
    pageState({ url: "https://b.test/" });
    expect(lock()).not.toBeNull();
  });

  it("keeps the lock by the page's address, not by what is being typed", async () => {
    const container = await render();
    pageState({ url: "http://a.test/" });
    await type(address(container), "https://typed.test");
    expect(container.querySelector('.browser-pane__address [role="img"]')).toBeNull();
  });
});

describe("the browser pane's fit to its width", () => {
  it("keeps 100% from the fit width up and shrinks the page below it, never under half", () => {
    expect(browserFitZoom(BROWSER_FIT_WIDTH)).toBe(1);
    expect(browserFitZoom(800)).toBe(1);
    expect(browserFitZoom(300)).toBe(0.76);
    expect(browserFitZoom(100)).toBe(0.5);
  });

  it("zooms the page to fit a narrow pane and sends the zoom again only when it changes", async () => {
    let width = 300;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ left: 0, top: 0, width, height: 600, right: width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
    );
    try {
      await render();
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(commands().filter((command) => (command as { kind: string }).kind === "zoom")).toEqual([
        { kind: "zoom", factor: 0.76 },
      ]);
      width = 900;
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(commands().filter((command) => (command as { kind: string }).kind === "zoom")).toEqual([
        { kind: "zoom", factor: 0.76 },
        { kind: "zoom", factor: 1 },
      ]);
    } finally {
      rect.mockRestore();
    }
  });
});
