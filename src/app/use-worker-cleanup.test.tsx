/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerCleanupProgress, WorkerCleanupSummary } from "../../shared/agent-contract";
import type { AgentBackend } from "../backend/agent-backend";
import { setLanguageMode } from "../i18n";
import { useWorkerCleanup } from "./use-worker-cleanup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  setLanguageMode("ko");
});

type Cleanup = ReturnType<typeof useWorkerCleanup>;

async function start(reclaim: (hook: () => Cleanup, onProgress?: WorkerCleanupProgress) => Promise<WorkerCleanupSummary>) {
  setLanguageMode("ko");
  let current!: Cleanup;
  const forgetSessions = vi.fn((_ids: ReadonlySet<string>) => undefined);
  const setAppNotice = vi.fn();
  const setAppError = vi.fn();
  const records = ["w1", "w2"].map((sessionId) => ({ sessionId, conductorSessionId: "boss" }));
  const backend = {
    delegations: {
      list: () => records,
      reclaimWorkers: (_id: string, onProgress?: WorkerCleanupProgress) => reclaim(() => current, onProgress),
    },
  } as unknown as Pick<AgentBackend, "delegations">;
  function Harness({ onReady }: { onReady: (hook: Cleanup) => void }) {
    const hook = useWorkerCleanup(backend, forgetSessions, setAppNotice, setAppError);
    useEffect(() => onReady(hook));
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root!.render(
      createElement(Harness, {
        onReady: (hook) => {
          current = hook;
        },
      }),
    ),
  );
  return { hook: () => current, forgetSessions, setAppNotice, setAppError };
}

const forgotten = (forget: { mock: { calls: [ReadonlySet<string>][] } }) => forget.mock.calls.map(([ids]) => [...ids]);

describe("useWorkerCleanup", () => {
  it("drops the cleaned up workers from the list together and says how many there were", async () => {
    const test = await start(async (hook, onProgress) => {
      onProgress?.(0, 2);
      hook().forgetDeletedSession("w1");
      hook().forgetDeletedSession("other");
      hook().forgetDeletedSession("w2");
      return { sessions: 2, worktrees: 1, kept: 0 };
    });
    const onProgress = vi.fn();
    await act(async () => test.hook().reclaimWorkers("boss", onProgress));
    expect(onProgress).toHaveBeenCalledWith(0, 2);
    expect(forgotten(test.forgetSessions)).toEqual([["other"], ["w1", "w2"]]);
    expect(test.setAppNotice).toHaveBeenCalledExactlyOnceWith("워커 2개를 정리했습니다.");
  });

  it("still drops what was removed when the cleanup fails halfway", async () => {
    const test = await start(async (hook) => {
      hook().forgetDeletedSession("w1");
      throw new Error("git stopped");
    });
    await act(async () => test.hook().reclaimWorkers("boss"));
    expect(forgotten(test.forgetSessions)).toEqual([["w1"]]);
    expect(test.setAppError).toHaveBeenCalledOnce();
    test.hook().forgetDeletedSession("w2");
    expect(forgotten(test.forgetSessions)).toEqual([["w1"], ["w2"]]);
  });

  it.each([
    [{ sessions: 0, worktrees: 0, kept: 0 }, undefined],
    [{ sessions: 0, worktrees: 0, kept: 2 }, "정리할 수 있는 워커가 없습니다. 확인이 필요한 워커 2개는 남겨 두었습니다."],
    [{ sessions: 1, worktrees: 0, kept: 2 }, "워커 1개를 정리했고, 확인이 필요한 워커 2개는 남겨 두었습니다."],
  ])("reports %o", async (summary, notice) => {
    const test = await start(async () => summary);
    await act(async () => test.hook().reclaimWorkers("boss"));
    expect(test.setAppNotice.mock.calls).toEqual(notice ? [[notice]] : []);
    expect(test.forgetSessions).not.toHaveBeenCalled();
  });
});
