/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteFileListResult } from "../../shared/mesh-ipc";
import { FileViewerPane } from "./file-viewer-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
  vi.restoreAllMocks();
});

const listing: RemoteFileListResult = {
  directory: "/home/me/project",
  platform: "posix",
  entries: [{ name: "README.md", path: "/home/me/project/README.md", kind: "file" }],
};

function install(listFiles: ReturnType<typeof vi.fn>): void {
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = { mesh: { listFiles } };
}

async function mount(connectionLost: boolean): Promise<{ container: HTMLElement; setLost(next: boolean): Promise<void> }> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = async (lost: boolean): Promise<void> => {
    await act(async () => {
      root!.render(
        createElement(FileViewerPane, {
          machineId: "m-home",
          machineLabel: "집 PC",
          initialDirectory: "/home/me/project",
          connectionLost: lost,
          onClose: () => undefined,
        }),
      );
    });
  };
  await render(connectionLost);
  return { container, setLost: render };
}

describe("FileViewerPane while its machine is away", () => {
  it("shows its own read error when the shell has no connection line for it", async () => {
    install(vi.fn().mockRejectedValue(new Error("terminal.list timed out")));
    const { container } = await mount(false);
    expect(container.querySelector(".browser-pane__error")?.textContent).toBe("terminal.list timed out");
  });

  it("keeps the error to itself while the machine is lost, then fills in once it is back", async () => {
    const listFiles = vi.fn().mockRejectedValueOnce(new Error("terminal.list timed out")).mockResolvedValue(listing);
    install(listFiles);
    const { container, setLost } = await mount(true);
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".browser-pane__error")).toBeNull();
    expect(container.querySelector(".file-pane__row")).toBeNull();

    await setLost(false);
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(listFiles).toHaveBeenLastCalledWith({ machineId: "m-home", directory: "/home/me/project" });
    expect(container.querySelector(".browser-pane__error")).toBeNull();
    expect(container.querySelector(".file-pane__name")?.textContent).toBe("README.md");
  });

  it("does not read again when the machine returns and the pane already has its files", async () => {
    const listFiles = vi.fn().mockResolvedValue(listing);
    install(listFiles);
    const { container, setLost } = await mount(false);
    expect(container.querySelector(".file-pane__name")?.textContent).toBe("README.md");

    await setLost(true);
    await setLost(false);
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it("shows the error again if the machine is back and the read still fails", async () => {
    const listFiles = vi.fn().mockRejectedValue(new Error("no such directory"));
    install(listFiles);
    const { container, setLost } = await mount(true);
    await setLost(false);
    // One retry on return, not a loop.
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".browser-pane__error")?.textContent).toBe("no such directory");
  });
});
