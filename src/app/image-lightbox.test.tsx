/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LightboxImage, LightboxProvider } from "./image-lightbox";

const SRC = "data:image/png;base64,AAAA";

describe("LightboxImage", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const parentClick = vi.fn();
  const parentWheel = vi.fn();
  const parentKey = vi.fn();

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    parentClick.mockReset();
    parentWheel.mockReset();
    parentKey.mockReset();
  });

  async function render(): Promise<HTMLImageElement> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(
          "div",
          { onClick: parentClick, onWheel: parentWheel, onKeyDown: parentKey },
          createElement(LightboxImage, { src: SRC, alt: "screen.png", title: "screen.png", className: "tool-image" }),
        ),
      );
    });
    const thumbnail = host.querySelector("img");
    if (!(thumbnail instanceof HTMLImageElement)) throw new Error("thumbnail did not mount");
    return thumbnail;
  }

  const dialog = () => document.body.querySelector<HTMLElement>(".image-lightbox");
  const zoomLabel = () => dialog()?.querySelector(".image-lightbox__zoom")?.textContent;
  const button = (label: string) =>
    dialog()?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;

  async function press(key: string): Promise<void> {
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
  }

  it("draws the thumbnail as a keyboard-reachable button that keeps its own class", async () => {
    const thumbnail = await render();
    expect(thumbnail.getAttribute("role")).toBe("button");
    expect(thumbnail.tabIndex).toBe(0);
    expect(thumbnail.className).toContain("tool-image");
    expect(thumbnail.getAttribute("aria-label")).toContain("screen.png");
    expect(dialog()).toBeNull();
  });

  it("opens on a click and on Enter and Space, in a modal dialog outside the transcript", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    expect(dialog()).not.toBeNull();
    expect(dialog()?.getAttribute("aria-modal")).toBe("true");
    expect(host?.contains(dialog())).toBe(false);
    expect(dialog()?.querySelector("img")?.getAttribute("src")).toBe(SRC);
    await press("Escape");
    expect(dialog()).toBeNull();

    for (const key of ["Enter", " "]) {
      await act(async () => {
        thumbnail.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
      expect(dialog()).not.toBeNull();
      await press("Escape");
    }
  });

  it("closes on Escape without letting the key reach anything underneath", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    const underneath = vi.fn();
    window.addEventListener("keydown", underneath);
    await press("Escape");
    window.removeEventListener("keydown", underneath);
    expect(dialog()).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
  });

  it("closes on the dark space around the picture and the close button, but not on the picture", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    await act(async () => dialog()?.querySelector<HTMLElement>(".image-lightbox__image")?.click());
    await act(async () => dialog()?.querySelector<HTMLElement>(".image-lightbox__toolbar")?.click());
    expect(dialog()).not.toBeNull();

    await act(async () => dialog()?.querySelector<HTMLElement>(".image-lightbox__stage")?.click());
    expect(dialog()).toBeNull();

    await act(async () => thumbnail.click());
    await act(async () => button("닫기")?.click());
    expect(dialog()).toBeNull();
  });

  it("gives focus back to the thumbnail when it closes", async () => {
    const thumbnail = await render();
    thumbnail.focus();
    await act(async () => thumbnail.click());
    expect(document.activeElement).toBe(button("닫기"));
    await press("Escape");
    expect(document.activeElement).toBe(thumbnail);
  });

  it("zooms with the keys and the buttons, and returns to the fit", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    expect(zoomLabel()).toBe("맞춤");
    expect(button("축소")?.disabled).toBe(true);
    expect(button("화면에 맞추기")?.disabled).toBe(true);

    await press("+");
    expect(zoomLabel()).toBe("125%");
    expect(button("축소")?.disabled).toBe(false);
    await act(async () => button("확대")?.click());
    expect(zoomLabel()).toBe("156%");
    await press("-");
    expect(zoomLabel()).toBe("125%");
    await act(async () => button("화면에 맞추기")?.click());
    expect(zoomLabel()).toBe("맞춤");

    await press("+");
    await press("0");
    expect(zoomLabel()).toBe("맞춤");
  });

  it("zooms a pinch without zooming the page, and toggles on a double click", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    const wheel = new WheelEvent("wheel", { deltaY: -20, ctrlKey: true, bubbles: true, cancelable: true });
    // happy-dom drops the modifier from a WheelEvent's init.
    Object.defineProperty(wheel, "ctrlKey", { value: true });
    await act(async () => {
      dialog()?.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(zoomLabel()).not.toBe("맞춤");

    await act(async () => button("화면에 맞추기")?.click());
    await act(async () => {
      dialog()
        ?.querySelector(".image-lightbox__image")
        ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(zoomLabel()).toBe("200%");
  });

  it("keeps Tab inside the dialog", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    const close = button("닫기");
    expect(document.activeElement).toBe(close);
    await press("Tab");
    expect(document.activeElement).not.toBe(thumbnail);
    expect(dialog()?.contains(document.activeElement)).toBe(true);
  });

  it("keeps its clicks, wheel and keys from the transcript row it was opened from", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    parentClick.mockReset();
    await act(async () => dialog()?.querySelector<HTMLElement>(".image-lightbox__stage")?.click());
    await act(async () => thumbnail.click());
    parentClick.mockReset();
    await act(async () => {
      dialog()?.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
      button("확대")?.click();
    });
    await act(async () => {
      button("확대")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(parentWheel).not.toHaveBeenCalled();
    expect(parentKey).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
  });

  it("says so when the picture cannot be loaded", async () => {
    const thumbnail = await render();
    await act(async () => thumbnail.click());
    await act(async () => {
      dialog()?.querySelector(".image-lightbox__image")?.dispatchEvent(new Event("error"));
    });
    expect(dialog()?.querySelector("[role=note]")?.textContent).toBe("이미지를 불러오지 못했습니다.");
    expect(button("확대")?.disabled).toBe(true);
    await press("Escape");
    expect(dialog()).toBeNull();
  });

  describe("inside a LightboxProvider", () => {
    async function renderProvided(showPicture: boolean, resetKey = "s-1"): Promise<void> {
      await act(async () => {
        root!.render(
          createElement(
            LightboxProvider,
            { resetKey },
            showPicture
              ? createElement(LightboxImage, { src: SRC, alt: "screen.png", title: "screen.png" })
              : createElement("p", null, "the row is gone"),
          ),
        );
      });
    }

    async function mountProvided(): Promise<HTMLImageElement> {
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await renderProvided(true);
      const thumbnail = host.querySelector("img");
      if (!(thumbnail instanceof HTMLImageElement)) throw new Error("thumbnail did not mount");
      return thumbnail;
    }

    it("opens the one lightbox the provider holds", async () => {
      const thumbnail = await mountProvided();
      await act(async () => thumbnail.click());
      expect(document.body.querySelectorAll(".image-lightbox")).toHaveLength(1);
      expect(host?.contains(dialog())).toBe(false);
      await press("Escape");
      expect(dialog()).toBeNull();
    });

    it("stays open when the row holding its picture goes away, as a row does when it folds or leaves the window", async () => {
      const thumbnail = await mountProvided();
      await act(async () => thumbnail.click());
      await renderProvided(false);
      expect(host?.querySelector("img")).toBeNull();
      expect(dialog()).not.toBeNull();
      expect(dialog()?.querySelector("img")?.getAttribute("src")).toBe(SRC);
      await press("Escape");
      expect(dialog()).toBeNull();
    });

    it("closes for another conversation", async () => {
      const thumbnail = await mountProvided();
      await act(async () => thumbnail.click());
      expect(dialog()).not.toBeNull();
      await renderProvided(true, "s-2");
      expect(dialog()).toBeNull();
    });

    it("does not come back when the reader returns to the conversation", async () => {
      const thumbnail = await mountProvided();
      await act(async () => thumbnail.click());
      await renderProvided(true, "s-2");
      await renderProvided(true, "s-1");
      expect(dialog()).toBeNull();
    });

    it("does not also open a lightbox of the picture's own", async () => {
      const thumbnail = await mountProvided();
      await act(async () => thumbnail.click());
      expect(document.body.querySelectorAll(".image-lightbox")).toHaveLength(1);
    });
  });
});
