/** @vitest-environment happy-dom */
import { createElement, Fragment, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Composer, composerQueue, saveComposerQueue } from "./composer";
import { releaseQueuedSession, subscribeComposerQueue } from "./composer-session";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let bump: () => void = () => undefined;
let duringRender: (() => void) | undefined;
const trace: string[] = [];
const mark = (label: string) => trace.push(performance.now().toFixed(1) + " " + label);

function Slow({ tick, busyMs }: { tick: number; busyMs: number }) {
  if (tick > 0 && duringRender) {
    const run = duringRender;
    duringRender = undefined;
    run();
    mark("slow-render-start");
    const end = performance.now() + busyMs;
    while (performance.now() < end) {}
    mark("slow-render-end");
  }
  return null;
}

function Host({ busyMs, composer }: { busyMs: number; composer: Record<string, unknown> }) {
  const [tick, setTick] = useState(0);
  bump = () => setTick((value) => value + 1);
  return createElement(Fragment, null,
    createElement(Slow, { tick, busyMs }),
    createElement(Composer, composer as never));
}

async function scenario(busyMs: number, ackDuringRender: false | "microtask" | "timer") {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, [
    { id: "held", text: "did the notice go out?", mode: "followUp", label: "Queued", images: [], files: [] },
  ]);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  root.render(createElement(Host, { busyMs, composer: {
    sessionId, running: false, sessionTitle: "Test", workspace: "/repo", workspaces: ["/repo"],
    commands: [], configOptions: [], runningSubmission: "queue", onSend: vi.fn(async () => undefined),
    onCancel: async () => undefined, onFlushQueued: async () => undefined, onCompact: () => {}, onNewSession: () => {},
    onWorkspaceChange: () => {}, onConfigChange: () => {}, onCycleThinking: () => {},
  } }));
  await wait(60);
  saveComposerQueue(sessionId, [...composerQueue(sessionId)]);
  await wait(60);
  expect(node.querySelectorAll(".composer-queue-item").length).toBe(1);

  trace.length = 0;
  const unsubscribe = subscribeComposerQueue(sessionId, () => mark("global=" + JSON.stringify(composerQueue(sessionId).map((entry) => entry.sending ? "S" : "H"))));
  let ack: () => void = () => undefined;
  const send = vi.fn(() => new Promise<void>((resolve) => { ack = resolve; }));
  if (ackDuringRender === "microtask") duringRender = () => { queueMicrotask(() => { mark("ack"); ack(); }); };
  if (ackDuringRender === "timer") duringRender = () => { setTimeout(() => { mark("ack"); ack(); }, 0); };
  mark("t0");
  bump();
  const released = releaseQueuedSession(sessionId, send);
  expect(composerQueue(sessionId)[0]?.sending).toBe(true);
  if (!ackDuringRender) { await wait(60); ack(); }
  await released;
  await wait(120);
  unsubscribe();
  const result = {
    global: composerQueue(sessionId).map((entry) => ({ id: entry.id, sending: entry.sending })),
    chips: node.querySelectorAll(".composer-queue-item").length,
    disabledButtons: node.querySelectorAll(".composer-queue-item button:disabled").length,
    stored: window.localStorage.getItem("peacock.composer.queue." + encodeURIComponent(sessionId)),
    sends: send.mock.calls.length,
  };
  root.unmount();
  node.remove();
  saveComposerQueue(sessionId, []);
  return result;
}

describe("a held entry released at the end of a turn", () => {
  it("stays gone when the acceptance lands while the sending render is still running", async () => {
    const result = await scenario(12, "timer");
    expect(result.sends).toBe(1);
    expect(result.global).toEqual([]);
    expect(result.chips).toBe(0);
  });

  it("is gone once the acceptance lands after the sending render settled", async () => {
    const result = await scenario(12, false);
    expect(result.global).toEqual([]);
    expect(result.chips).toBe(0);
  });

  it("stays gone when the acceptance lands between the sending commit and its effects", async () => {
    const result = await scenario(12, "microtask");
    expect(result.sends).toBe(1);
    expect(result.global).toEqual([]);
    expect(result.chips).toBe(0);
  });
});
