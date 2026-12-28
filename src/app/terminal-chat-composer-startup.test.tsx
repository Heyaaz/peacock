/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionCapabilities, TerminalStartup } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { TerminalChatComposer } from "./terminal-chat-composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const CANNOT = "지금은 채팅으로 보낼 수 없습니다";

async function hint(terminalStartup: TerminalStartup | undefined, remote: boolean, send = false) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const session = {
    id: "terminal-a",
    title: "alpha",
    status: "idle",
    ...(terminalStartup ? { terminalStartup } : {}),
  } as AgentSession;
  await act(async () => {
    root!.render(
      createElement(TerminalChatComposer, {
        session,
        capabilities: { send, cancel: true } as SessionCapabilities,
        agentName: "Claude Code",
        remote,
        terminalReachable: !remote,
        onSend: async () => "prompt" as const,
        onCancel: async () => undefined,
        onOpenTerminal: () => undefined,
      }),
    );
  });
  return container.querySelector(".composer-hint, .composer-error");
}

describe("why the chat cannot be used yet, on a phone", () => {
  it("says the agent is getting ready while it starts", async () => {
    const shown = await hint("starting", true);
    expect(shown!.textContent).toBe("Claude Code 준비 중입니다.");
  });

  it("says to answer on the Mac rather than calling a question 'getting ready'", async () => {
    const shown = await hint("needs-answer", true);
    expect(shown!.textContent).toBe("Mac의 터미널에서 Claude Code 확인 창에 답해 주세요.");
  });

  it("says it even when the agent would take text", async () => {
    const shown = await hint("needs-answer", true, true);
    expect(shown!.textContent).toContain("Mac의 터미널에서");
  });

  it("shows a failed start as an error", async () => {
    const shown = await hint("failed", true);
    expect(shown!.className).toBe("composer-error");
    expect(shown!.textContent).toBe("Mac에서 Claude Code을(를) 시작하지 못했습니다. Mac에서 확인해 주세요.");
  });

  it("says a session that was not trusted did not start", async () => {
    const shown = await hint("cancelled", true);
    expect(shown!.textContent).toBe("폴더를 신뢰하지 않아 세션을 시작하지 않았습니다.");
  });

  it("keeps the old words when the chat really cannot be used", async () => {
    const shown = await hint(undefined, true);
    expect(shown!.textContent).toContain(CANNOT);
  });

  it.each(["starting", "needs-answer", "failed"] as const)("keeps the Mac's own words while %s", async (state) => {
    const shown = await hint(state, false);
    expect(shown!.textContent).toContain(CANNOT);
  });

  it.each([
    ["starting", "Claude Code is getting ready."],
    ["needs-answer", "Answer Claude Code's prompt in its terminal on your Mac."],
    ["failed", "Claude Code could not start on your Mac. Check it there."],
    ["cancelled", "The folder was not trusted, so the session did not start."],
  ] as const)("says %s in English", async (state, text) => {
    setLanguageMode("en");
    const shown = await hint(state, true);
    expect(shown!.textContent).toBe(text);
  });
});
