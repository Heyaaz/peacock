/**
 * @vitest-environment happy-dom
 */
import { StrictMode, act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBackend } from "../backend/agent-backend";
import type { TranscriptItem } from "../backend/types";
import { cacheTranscript, updateTranscriptItem } from "../transcript-utils";
import {
  scheduleTranscriptFrame,
  transcriptsKeepShape,
  useTranscriptStore,
  type TranscriptCommitScheduler,
} from "./use-transcript-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Store = ReturnType<typeof useTranscriptStore>;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function message(id: string, content: string, role: "user" | "assistant" = "assistant"): TranscriptItem {
  return { kind: "message", id, sessionId: "s1", role, content, createdAt: "10:00", streaming: true };
}

function manualScheduler() {
  const pending: Array<() => void> = [];
  let cancelled = 0;
  const schedule: TranscriptCommitScheduler = (commit) => {
    let live = true;
    pending.push(() => {
      if (live) commit();
    });
    return () => {
      live = false;
      cancelled += 1;
    };
  };
  return {
    schedule,
    pending,
    cancelled: () => cancelled,
    flush: () => {
      const due = pending.splice(0);
      act(() => {
        for (const run of due) run();
      });
    },
  };
}

function Host({
  schedule,
  onCommit,
  backend = {} as AgentBackend,
}: {
  schedule: TranscriptCommitScheduler;
  onCommit: (store: Store) => void;
  backend?: AgentBackend;
}) {
  const store = useTranscriptStore(backend, schedule);
  useEffect(() => onCommit(store));
  return null;
}

function mount(schedule: TranscriptCommitScheduler, backend?: AgentBackend) {
  const seen = { store: undefined as Store | undefined, renders: 0 };
  const onCommit = (store: Store): void => {
    seen.store = store;
    seen.renders += 1;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(Host, { schedule, onCommit, backend })));
  return seen;
}

function appendDelta(store: Store, delta: string): void {
  store.setTranscripts((current) =>
    updateTranscriptItem(current, "s1", "m1", (item) =>
      item.kind === "message" ? { ...item, content: item.content + delta } : item,
    ),
  );
}

describe("useTranscriptStore commits", () => {
  it("shows streamed text once a frame while its reference stays current at once", () => {
    const frames = manualScheduler();
    const seen = mount(frames.schedule);
    act(() => seen.store!.setTranscripts((current) => cacheTranscript(current, "s1", [message("m1", "")])));
    expect(seen.store!.transcripts.s1).toHaveLength(1);
    const renders = seen.renders;

    act(() => {
      for (let index = 0; index < 200; index += 1) appendDelta(seen.store!, "x");
    });

    expect(seen.renders).toBe(renders);
    expect(frames.pending).toHaveLength(1);
    expect(seen.store!.transcriptsRef.current.s1![0]).toMatchObject({ content: "x".repeat(200) });
    expect(seen.store!.transcripts.s1![0]).toMatchObject({ content: "" });

    frames.flush();

    expect(seen.renders).toBe(renders + 1);
    expect(seen.store!.transcripts).toBe(seen.store!.transcriptsRef.current);
    expect(seen.store!.transcripts.s1![0]).toMatchObject({ content: "x".repeat(200) });
  });

  it("commits at once when rows or sessions change, taking the waiting text with it", () => {
    const frames = manualScheduler();
    const seen = mount(frames.schedule);
    act(() => seen.store!.setTranscripts((current) => cacheTranscript(current, "s1", [message("m1", "")])));
    act(() => appendDelta(seen.store!, "partial"));
    expect(frames.pending).toHaveLength(1);

    act(() =>
      seen.store!.setTranscripts((current) =>
        cacheTranscript(current, "s1", [...current.s1!, message("m2", "next")]),
      ),
    );

    expect(frames.cancelled()).toBe(1);
    expect(seen.store!.transcripts.s1!.map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(seen.store!.transcripts.s1![0]).toMatchObject({ content: "partial" });

    act(() => seen.store!.setTranscripts((current) => cacheTranscript(current, "s2", [])));
    expect(Object.keys(seen.store!.transcripts)).toEqual(["s1", "s2"]);
  });

  it("ignores an update that leaves the transcripts as they are", () => {
    const frames = manualScheduler();
    const seen = mount(frames.schedule);
    const renders = seen.renders;
    act(() => seen.store!.setTranscripts((current) => current));
    expect(frames.pending).toHaveLength(0);
    expect(seen.renders).toBe(renders);
  });

  it("still shows waiting text after a remount under StrictMode", () => {
    const frames = manualScheduler();
    const seen = { store: undefined as Store | undefined };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const onCommit = (store: Store): void => {
      if (!seen.store) {
        store.setTranscripts((current) => cacheTranscript(current, "s1", [message("m1", "")]));
        appendDelta(store, "early");
      }
      seen.store = store;
    };
    act(() =>
      root!.render(createElement(StrictMode, null, createElement(Host, { schedule: frames.schedule, onCommit }))),
    );
    expect(seen.store!.transcripts.s1![0]).toMatchObject({ content: "early" });
  });

  it("drops a waiting commit when the store goes away", () => {
    const frames = manualScheduler();
    const seen = mount(frames.schedule);
    act(() => seen.store!.setTranscripts((current) => cacheTranscript(current, "s1", [message("m1", "")])));
    act(() => appendDelta(seen.store!, "x"));
    act(() => root!.unmount());
    root = undefined;
    expect(frames.cancelled()).toBe(1);
  });

  it("primes the transcript revision from the initial page so an unchanged poll skips changes", async () => {
    const frames = manualScheduler();
    const getTranscriptRevision = vi.fn(async () => "r1");
    const getTranscriptChanges = vi.fn(async () => ({ kind: "patch" as const, items: [] }));
    const backend = {
      getTranscriptPage: vi.fn(async () => ({
        items: [message("m1", "a")],
        requests: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
      })),
      getTranscriptRevision,
      getTranscriptChanges,
    } as unknown as AgentBackend;
    const seen = mount(frames.schedule, backend);
    await act(async () => {
      await seen.store!.readTranscriptPage(
        "s1",
        undefined,
        "replace",
        { kind: "latest" },
      );
      await Promise.resolve();
    });
    expect(seen.store!.transcriptRevisionsRef.current.get("s1")).toBe("r1");
    await act(async () => {
      await seen.store!.refreshTranscriptPage("s1");
    });
    expect(getTranscriptRevision).toHaveBeenCalledTimes(2);
    expect(getTranscriptChanges).not.toHaveBeenCalled();
  });

  it("merges a live batch in one pass and skips rows a historical page does not show", () => {
    const frames = manualScheduler();
    const seen = mount(frames.schedule);
    const current = [message("m1", "a"), message("m2", "b")];
    expect(
      seen.store!.mergeLiveTranscriptItems("s1", current, [message("m2", "b2"), message("m3", "c")])
        .map((item) => item.id),
    ).toEqual(["m1", "m2", "m3"]);
    act(() =>
      seen.store!.updateTranscriptPageState("s1", (state) => ({ ...state, hasMoreAfter: true })),
    );
    const historical = seen.store!.mergeLiveTranscriptItems("s1", current, [
      message("m3", "c"),
      message("m2", "b2"),
      message("m4", "d"),
    ]);
    expect(historical.map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(historical[0]).toBe(current[0]);
    expect(historical[1]).toMatchObject({ content: "b2" });
    expect(seen.store!.mergeLiveTranscriptItems("s1", current, [message("m9", "z")])).toBe(current);
  });
});

describe("transcriptsKeepShape", () => {
  const a = message("a", "1");
  const b = message("b", "2");

  it("treats changed text in the same rows as the same shape", () => {
    expect(transcriptsKeepShape({ s1: [a, b] }, { s1: [a, { ...b, content: "3" } as TranscriptItem] })).toBe(true);
    expect(transcriptsKeepShape({ s1: [a], s2: [b] }, { s2: [b], s1: [a] })).toBe(true);
  });

  it("sees added, removed or replaced rows and sessions", () => {
    expect(transcriptsKeepShape({ s1: [a] }, { s1: [a, b] })).toBe(false);
    expect(transcriptsKeepShape({ s1: [a, b] }, { s1: [b, a] })).toBe(false);
    expect(transcriptsKeepShape({ s1: [a] }, { s1: [a], s2: [] })).toBe(false);
    expect(transcriptsKeepShape({ s1: [a], s2: [] }, { s1: [a], s3: [] })).toBe(false);
  });
});

describe("scheduleTranscriptFrame", () => {
  it("commits on the next animation frame and only once", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      frames[handle - 1] = () => undefined;
    });
    const commit = vi.fn();
    scheduleTranscriptFrame(commit);
    expect(commit).not.toHaveBeenCalled();
    frames[0]!(0);
    expect(commit).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("still commits when no frame is drawn, as in a hidden window", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      frames[handle - 1] = () => undefined;
    });
    const commit = vi.fn();
    scheduleTranscriptFrame(commit);
    vi.runAllTimers();
    expect(commit).toHaveBeenCalledTimes(1);
    frames[0]!(0);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("commits nothing once cancelled", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      frames[handle - 1] = () => undefined;
    });
    const commit = vi.fn();
    const cancel = scheduleTranscriptFrame(commit);
    cancel();
    frames[0]!(0);
    vi.runAllTimers();
    expect(commit).not.toHaveBeenCalled();
  });
});
