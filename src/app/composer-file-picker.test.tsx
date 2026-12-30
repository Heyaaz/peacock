// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Composer } from "./composer";
import type { ComposerProps } from "./composer";

const mocks = vi.hoisted(() => ({ pick: vi.fn(), read: vi.fn() }));
vi.mock("../native/native-workspace-ops", () => ({
  nativePickFiles: mocks.pick,
  nativeReadDroppedFile: mocks.read,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => undefined }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
});

it("attaches files from the native picker and names the ones it could not read", async () => {
  const prepareFiles = vi.fn(async (files: File[]) =>
    files.map((file) => ({ id: file.name, name: file.name, mimeType: file.type, size: 1, token: "t".repeat(43) })),
  );
  (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = {
    nativeRuntime: true,
    settings: { isNativeFile: () => true, prepareFiles, discardAttachments: vi.fn(async () => undefined) },
    onCycleEffort: () => () => {},
  };
  const good = new File(["x"], "ideas.md", { type: "text/markdown" });
  mocks.pick.mockResolvedValue(["/Users/me/Desktop/ideas.md", "/Users/me/Desktop/empty.md"]);
  mocks.read.mockResolvedValueOnce(good).mockRejectedValueOnce("empty");
  const shell = document.createElement("div");
  shell.className = "app-shell";
  document.body.append(shell);
  const root = createRoot(shell);
  const props = {
    sessionId: "picker",
    running: false,
    sessionTitle: "Test",
    workspace: "/repo",
    workspaces: ["/repo"],
    commands: [],
    configOptions: [],
    runningSubmission: "queue",
    onSend: vi.fn(async () => undefined),
    onCancel: vi.fn(async () => undefined),
    onFlushQueued: vi.fn(async () => undefined),
    onCompact: () => {},
    onNewSession: () => {},
    onWorkspaceChange: () => {},
    onConfigChange: () => {},
    onCycleThinking: () => {},
  } as unknown as ComposerProps;
  await act(async () => root.render(createElement(Composer, props)));
  await act(async () => {
    shell.querySelector<HTMLButtonElement>('button[title="파일 첨부"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(mocks.read).toHaveBeenNthCalledWith(1, "/Users/me/Desktop/ideas.md", undefined, true);
  expect(prepareFiles).toHaveBeenCalledExactlyOnceWith([good]);
  expect(shell.textContent).toContain("ideas.md");
  expect(shell.textContent).toContain("empty.md: 빈 파일은 첨부할 수 없습니다.");
  await act(async () => root.unmount());
  shell.remove();
});
