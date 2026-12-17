/** @vitest-environment happy-dom */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer, composerQueue, saveComposerQueue } from "./composer";
import { subscribeComposerQueue } from "./composer-session";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
it("never writes one session's held queue under another session's key", async () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  saveComposerQueue(a, [{ id: "held-a", text: "for session A only", mode: "followUp", label: "Queued", images: [], files: [] }]);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const props = (sessionId: string) => ({
    sessionId, running: false, sessionTitle: "Test", workspace: "/repo", workspaces: ["/repo"],
    commands: [], configOptions: [], runningSubmission: "queue", onSend: vi.fn(async () => undefined),
    onCancel: async () => undefined, onFlushQueued: async () => undefined, onCompact: () => {}, onNewSession: () => {},
    onWorkspaceChange: () => {}, onConfigChange: () => {}, onCycleThinking: () => {},
  });
  root.render(createElement(Composer, props(a) as never));
  await wait(60);
  const seen: string[] = [];
  const unsubscribe = subscribeComposerQueue(b, () => {
    seen.push(JSON.stringify(composerQueue(b).map((entry) => entry.id)) + " stored=" + String(window.localStorage.getItem("peacock.composer.queue." + encodeURIComponent(b)) !== null));
  });
  root.render(createElement(Composer, props(b) as never));
  await wait(60);
  unsubscribe();
  root.unmount(); node.remove(); saveComposerQueue(a, []); saveComposerQueue(b, []);
  expect(seen.some((entry) => entry.includes("held-a"))).toBe(false);
});
