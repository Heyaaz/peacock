/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMainWindowDrag } from "./main-window-drag";

afterEach(() => {
  document.body.replaceChildren();
});

function mount() {
  const header = document.createElement("header");
  header.className = "chat-header";
  const title = document.createElement("span");
  const button = document.createElement("button");
  const icon = document.createElement("svg");
  button.append(icon);
  header.append(title, button);
  const body = document.createElement("main");
  document.body.append(header, body);
  return { header, title, icon, body };
}

const press = (element: Element, init: MouseEventInit = {}) =>
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...init }));

function windowMock() {
  return { startDragging: vi.fn(async () => undefined), toggleMaximize: vi.fn(async () => undefined) };
}

describe("installMainWindowDrag", () => {
  it("drags the window from the bare header and its text", () => {
    const window = windowMock();
    const { header, title } = mount();
    installMainWindowDrag(document, window);
    press(header);
    press(title);
    expect(window.startDragging).toHaveBeenCalledTimes(2);
  });

  it("leaves controls, other areas and other buttons alone", () => {
    const window = windowMock();
    const { header, icon, body } = mount();
    installMainWindowDrag(document, window);
    press(icon);
    press(body);
    press(header, { button: 2 });
    expect(window.startDragging).not.toHaveBeenCalled();
  });

  it("toggles maximize on a double click and stops after disposal", () => {
    const window = windowMock();
    const { header } = mount();
    const dispose = installMainWindowDrag(document, window);
    press(header, { detail: 2 });
    expect(window.toggleMaximize).toHaveBeenCalledTimes(1);
    dispose();
    press(header);
    expect(window.startDragging).not.toHaveBeenCalled();
  });
});
