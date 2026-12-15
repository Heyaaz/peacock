/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { installQuickWindowDrag } from "./quick-window-drag";

afterEach(() => {
  document.body.replaceChildren();
});

function mount() {
  const panel = document.createElement("form");
  panel.className = "quick-input";
  const field = document.createElement("textarea");
  panel.append(field);
  document.body.append(panel);
  return { panel, field };
}

const press = (element: Element, init: MouseEventInit = {}) =>
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...init }));

describe("installQuickWindowDrag", () => {
  it("starts dragging when the bare panel is pressed with the primary button", () => {
    const startDragging = vi.fn(async () => undefined);
    const { panel } = mount();
    installQuickWindowDrag(document, startDragging);
    press(panel);
    expect(startDragging).toHaveBeenCalledTimes(1);
  });

  it("leaves controls and other buttons alone", () => {
    const startDragging = vi.fn(async () => undefined);
    const { panel, field } = mount();
    installQuickWindowDrag(document, startDragging);
    press(field);
    press(panel, { button: 2 });
    expect(startDragging).not.toHaveBeenCalled();
  });

  it("reports a drag that fails and stops after removal", async () => {
    const onError = vi.fn();
    const startDragging = vi.fn(async () => {
      throw new Error("not allowed");
    });
    const { panel } = mount();
    const remove = installQuickWindowDrag(document, startDragging, onError);
    press(panel);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "not allowed" })));
    remove();
    press(panel);
    expect(startDragging).toHaveBeenCalledTimes(1);
  });
});
