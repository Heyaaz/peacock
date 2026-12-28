/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { forgetUndeliveredMessage, returnUndeliveredMessage } from "../composer-draft-store";
import { useUndeliveredAlert } from "./use-undelivered-alert";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Host({ report }: { report: (message: string) => void }) {
  useUndeliveredAlert(report);
  return null;
}

describe("telling the person a first message did not go", () => {
  it("reports it once through the app's error notice, and says when it is not known", async () => {
    const report = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(createElement(Host, { report })));

    await act(async () => returnUndeliveredMessage("terminal-a", { text: "x", detail: "not ready", uncertain: false }));
    expect(report).toHaveBeenCalledExactlyOnceWith("첫 메시지를 보내지 못했습니다. 채팅 입력창에 남겨 두었습니다.");

    await act(async () => forgetUndeliveredMessage("terminal-a"));
    expect(report).toHaveBeenCalledTimes(1);

    await act(async () => returnUndeliveredMessage("terminal-b", { text: "x", detail: "broken pipe", uncertain: true }));
    expect(report).toHaveBeenLastCalledWith("첫 메시지가 전송됐는지 확인할 수 없습니다. 터미널과 채팅 입력창을 확인해 주세요.");

    act(() => root.unmount());
    forgetUndeliveredMessage("terminal-b");
    window.localStorage.clear();
  });
});
