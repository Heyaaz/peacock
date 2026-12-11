/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsDesktopBridge } from "../../shared/agent-contract";
import { AppErrorBoundary, AppErrorScreen } from "./app-error-boundary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  logged.mockRestore();
  vi.useRealTimers();
});

function Broken(): never {
  throw new Error("shell exploded");
}

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(label));
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

function bridge(overrides: Partial<SettingsDesktopBridge> = {}): SettingsDesktopBridge {
  return {
    getSystemInfo: vi.fn().mockResolvedValue({ appVersion: "0.4.0", userData: "/data" }),
    revealDataFolder: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as SettingsDesktopBridge;
}

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("AppErrorBoundary", () => {
  it("shows the error screen instead of a blank window", async () => {
    await act(async () => {
      root.render(createElement(AppErrorBoundary, null, createElement(Broken)));
    });
    expect(host.querySelector("h1")?.textContent).toBe("화면을 표시하지 못했습니다");
    expect(host.querySelector(".app-error__details")?.textContent).toContain("error: Error: shell exploded");
    // The details carry React's account of where it happened.
    expect(host.querySelector(".app-error__details")?.textContent).toContain("components:");
    expect(logged).toHaveBeenCalledWith(
      "[peacock] the window failed to render:",
      expect.any(Error),
      expect.any(String),
    );
  });

  it("renders its children while nothing has failed", async () => {
    await act(async () => {
      root.render(createElement(AppErrorBoundary, null, createElement("p", { id: "app" }, "app")));
    });
    expect(host.querySelector("#app")?.textContent).toBe("app");
    expect(host.querySelector(".app-error")).toBeNull();
  });
});

describe("AppErrorScreen", () => {
  it("puts focus on reload and reloads when asked", async () => {
    const onReload = vi.fn();
    await act(async () => {
      root.render(createElement(AppErrorScreen, { error: new Error("x"), onReload, bridge: undefined }));
    });
    expect(document.activeElement).toBe(button("다시 불러오기"));
    await act(async () => {
      button("다시 불러오기").click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("copies the details and says so", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    await act(async () => {
      root.render(
        createElement(AppErrorScreen, { error: new Error("copy me"), bridge: bridge(), onReload: vi.fn() }),
      );
    });
    await act(async () => {
      button("세부 정보 복사").click();
    });
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain("error: Error: copy me");
    // The host said which build this is.
    expect(copied).toContain("app: Peacock 0.4.0");
    expect(host.textContent).toContain("복사했습니다");
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(host.textContent).not.toContain("복사했습니다");
    expect(button("세부 정보 복사")).toBeTruthy();
  });

  it("points at the text when the clipboard refuses", async () => {
    setClipboard(vi.fn().mockRejectedValue(new Error("denied")));
    await act(async () => {
      root.render(createElement(AppErrorScreen, { error: new Error("x"), bridge: undefined, onReload: vi.fn() }));
    });
    await act(async () => {
      button("세부 정보 복사").click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("직접 선택해 복사하세요");
    // The text stays selectable and reachable by keyboard.
    expect(host.querySelector(".app-error__details")?.getAttribute("tabindex")).toBe("0");
  });

  it("opens the data folder through the desktop bridge, and says when it cannot", async () => {
    const revealDataFolder = vi.fn().mockRejectedValueOnce(new Error("no Finder")).mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        createElement(AppErrorScreen, { error: new Error("x"), bridge: bridge({ revealDataFolder }), onReload: vi.fn() }),
      );
    });
    await act(async () => {
      button("데이터 폴더 열기").click();
    });
    expect(revealDataFolder).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("no Finder");
    await act(async () => {
      button("데이터 폴더 열기").click();
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("offers no folder button in a plain browser window", async () => {
    await act(async () => {
      root.render(createElement(AppErrorScreen, { error: new Error("x"), bridge: undefined, onReload: vi.fn() }));
    });
    expect([...host.querySelectorAll("button")].some((candidate) => candidate.textContent?.includes("데이터 폴더"))).toBe(
      false,
    );
    expect(button("다시 불러오기")).toBeTruthy();
  });

  it("still shows the screen when the host cannot name its version", async () => {
    await act(async () => {
      root.render(
        createElement(AppErrorScreen, {
          error: new Error("x"),
          bridge: bridge({ getSystemInfo: vi.fn().mockRejectedValue(new Error("gone")) }),
          onReload: vi.fn(),
        }),
      );
    });
    expect(host.querySelector(".app-error__details")?.textContent).not.toContain("app:");
  });
});
