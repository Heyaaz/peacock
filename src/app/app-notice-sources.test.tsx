/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences } from "../backend/types";
import { createSessionActions } from "./session-actions";
import { usePreferenceToggles } from "./use-preference-toggles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Which of the shell's messages are failures, which stay until they are closed, and which only
 * mention something and go by themselves.
 */

function sessionActions(cycleThinking: () => Promise<string | undefined>) {
  const setAppError = vi.fn();
  const setAppNotice = vi.fn();
  const actions = createSessionActions({
    backend: { cycleThinking } as never,
    configOptions: {},
    resolveSessionId: async (id: string) => id,
    setAppError,
    setAppNotice,
    setConfigOptions: vi.fn(),
    setSessions: vi.fn(),
    setResumeOpen: vi.fn(),
    setHistoryLoading: vi.fn(),
    setHistoryError: vi.fn(),
    setHistorySessions: vi.fn(),
    setResumingId: vi.fn(),
  });
  return { actions, setAppError, setAppNotice };
}

describe("switching the thinking level", () => {
  it("only mentions that the model cannot, and goes by itself", async () => {
    const { actions, setAppError, setAppNotice } = sessionActions(async () => undefined);
    await actions.cycleThinking("session-1");
    expect(setAppNotice).toHaveBeenCalledExactlyOnceWith("현재 모델은 추론 effort 전환을 지원하지 않습니다.");
    expect(setAppError).not.toHaveBeenCalled();
  });

  it("says nothing when it switched", async () => {
    const { actions, setAppError, setAppNotice } = sessionActions(async () => "high");
    await actions.cycleThinking("session-1");
    expect(setAppNotice).not.toHaveBeenCalled();
    expect(setAppError).not.toHaveBeenCalled();
  });

  it("keeps a failure until it is closed", async () => {
    const { actions, setAppError, setAppNotice } = sessionActions(async () => {
      throw new Error("연결이 끊겼습니다");
    });
    await actions.cycleThinking("session-1");
    expect(setAppError).toHaveBeenCalledTimes(1);
    expect(setAppError.mock.calls[0]![0]).toContain("연결이 끊겼습니다");
    expect(setAppNotice).not.toHaveBeenCalled();
  });
});

describe("the thought toggle in a browser", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
  });

  async function toggleWithoutHostSettings() {
    const setAppError = vi.fn();
    const setAppNotice = vi.fn();
    const handle: { toggle: () => void } = { toggle: () => undefined };
    function Host() {
      const { toggleThoughtsExpanded } = usePreferenceToggles(
        undefined,
        { current: { thoughtsExpanded: false } as AgentControlPreferences },
        vi.fn(),
        setAppError,
        setAppNotice,
      );
      useEffect(() => {
        handle.toggle = toggleThoughtsExpanded;
      });
      return null;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(Host));
    });
    handle.toggle();
    return { setAppError, setAppNotice };
  }

  it("says that the preference belongs to the desktop app, and lets that go by itself", async () => {
    const { setAppError, setAppNotice } = await toggleWithoutHostSettings();
    expect(setAppNotice).toHaveBeenCalledExactlyOnceWith("설정은 Peacock 데스크톱 앱에서 열 수 있습니다.");
    expect(setAppError).not.toHaveBeenCalled();
  });
});
