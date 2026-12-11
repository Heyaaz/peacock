/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract";
import type { RemoteTerminalBridge, RemoteTerminalHandlers } from "../../shared/remote-protocol";
import type { TerminalExitEvent, TerminalOutputEvent, TerminalViewBridge } from "../../shared/terminal-ipc";
import { setLanguageMode } from "../i18n";
import { remoteTerminalViewBridge } from "./remote-terminal-bridge";
import { RemoteTerminalPane } from "./remote-terminal-pane";
import { remoteTerminalEndMessage } from "./remote-terminal-problem";

/** A phone's live view of another computer's terminal (mobile M4): the view's bridge and the pane around it. */

const views: Array<{ bridge?: TerminalViewBridge; cwd: string }> = [];
vi.mock("./terminal-view", () => ({
  TerminalView: (props: { bridge?: TerminalViewBridge; cwd: string }) => {
    views.push(props);
    return createElement("section", { "data-fake-terminal": "" });
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setLanguageMode("ko");
  document.body.innerHTML = "";
  views.splice(0);
});

const session: AgentSession = {
  id: "terminal-air",
  title: "Air shell",
  subtitle: "~/code",
  workspace: "~/code",
  runtime: "terminal" as AgentSession["runtime"],
  status: "idle",
  updatedAt: "",
  pinned: false,
  unread: false,
  accent: "#fff",
  ownership: "gajae",
  attachment: "attached",
  agentKind: "shell",
  machineName: "Air",
} as AgentSession;

/** A host that streams terminals: every open is kept so a test can play the host's side of it. */
function fakeOpen() {
  const opened: Array<{ sessionId: string; handlers: RemoteTerminalHandlers; sent: string[]; closed: boolean }> = [];
  const open: NonNullable<RemoteTerminalBridge["open"]> = (sessionId, handlers) => {
    const entry = { sessionId, handlers, sent: [] as string[], closed: false };
    opened.push(entry);
    return {
      send: (data) => entry.sent.push(data),
      close: () => {
        entry.closed = true;
      },
    };
  };
  return { open, opened };
}

function bridgeWith(events = { onReady: vi.fn(), onUncertain: vi.fn(), onEnd: vi.fn() }) {
  const host = fakeOpen();
  const bridge = remoteTerminalViewBridge(host.open, "terminal-air", "~/code", events);
  const outputs: TerminalOutputEvent[] = [];
  const exits: TerminalExitEvent[] = [];
  bridge.onOutput((event) => outputs.push(event));
  bridge.onExit((event) => exits.push(event));
  return { ...host, bridge, outputs, exits, events };
}

describe("remoteTerminalViewBridge", () => {
  it("starts by attaching, at the size the host gives, and passes output and typing through", async () => {
    const view = bridgeWith();
    const started = view.bridge.start({ token: 1, cwd: "~/code", cols: 40, rows: 20, session: "x", restart: true });
    expect(view.opened).toHaveLength(1);
    expect(view.opened[0]!.sessionId).toBe("terminal-air");
    view.opened[0]!.handlers.onReady({ cols: 120, rows: 36 });
    const info = await started;
    expect(info).toMatchObject({ cwd: "~/code", backend: "hc", remote: true, grid: { cols: 120, rows: 36 } });
    expect(view.events.onReady).toHaveBeenCalledTimes(1);
    view.opened[0]!.handlers.onOutput("$ ");
    expect(view.outputs).toEqual([{ id: info.id, data: "$ " }]);
    view.bridge.write(info.id, "ls\r");
    view.bridge.write("someone-else", "nope");
    expect(view.opened[0]!.sent).toEqual(["ls\r"]);
  });

  it("never resizes the terminal and lets go of the attach when the view goes", async () => {
    const view = bridgeWith();
    const started = view.bridge.start({ token: 7, cwd: "~", cols: 80, rows: 24 });
    view.opened[0]!.handlers.onReady({ cols: 100, rows: 30 });
    await started;
    view.bridge.resize("remote-1", 10, 5);
    view.bridge.setPaused("remote-1", true);
    expect(view.opened[0]!.sent).toEqual([]);
    await view.bridge.dispose(7);
    expect(view.opened[0]!.closed).toBe(true);
  });

  it("fails the start with the host's reason when the attach is refused, and tells it only once", async () => {
    const view = bridgeWith();
    const started = view.bridge.start({ token: 1, cwd: "~", cols: 80, rows: 24 });
    view.opened[0]!.handlers.onEnd({ kind: "refused", status: 409, message: "Open this terminal on the desktop first" });
    await expect(started).rejects.toThrow("데스크톱에서 먼저 이 터미널을 여세요.");
    expect(view.events.onEnd).not.toHaveBeenCalled();
    expect(view.exits).toEqual([]);
  });

  it("ends a showing view as an exit or a disconnect", async () => {
    const view = bridgeWith();
    const first = view.bridge.start({ token: 1, cwd: "~", cols: 80, rows: 24 });
    view.opened[0]!.handlers.onReady({ cols: 80, rows: 24 });
    const one = await first;
    view.opened[0]!.handlers.onEnd({ kind: "exited", exitCode: 3 });
    const second = view.bridge.start({ token: 2, cwd: "~", cols: 80, rows: 24 });
    view.opened[1]!.handlers.onReady({ cols: 80, rows: 24 });
    const two = await second;
    view.opened[1]!.handlers.onEnd({ kind: "closed", reason: "resized" });
    expect(view.exits).toEqual([
      { id: one.id, exitCode: 3 },
      { id: two.id, exitCode: 0, disconnected: true },
    ]);
    expect(view.events.onEnd).toHaveBeenCalledTimes(2);
  });

  it("refuses an image paste and points no path at this phone's files", async () => {
    const view = bridgeWith();
    await expect(view.bridge.savePastedImage("image/png", new ArrayBuffer(1))).rejects.toThrow(
      "휴대폰에서는 이미지를 터미널에 붙여 넣을 수 없습니다.",
    );
    expect(view.bridge.pathForFile({} as File)).toBe("");
  });
});

describe("remoteTerminalEndMessage", () => {
  it.each([
    [{ kind: "closed" as const, reason: "access-removed" }, "터미널 권한이 바뀌어 연결을 닫았습니다."],
    [{ kind: "closed" as const, reason: "resized" }, "데스크톱에서 터미널 크기가 바뀌어 연결을 닫았습니다. 마지막 입력은 보내지 않았습니다. 다시 연결하세요."],
    [{ kind: "closed" as const, reason: "sequence-gap" }, "전송 결과를 확인하지 못한 입력이 있어 연결을 닫았습니다. 다시 연결하세요."],
    [{ kind: "closed" as const, reason: "stalled" }, "화면을 받는 속도가 너무 느려 연결을 닫았습니다. 다시 연결하세요."],
    [{ kind: "closed" as const, reason: "input-failed" }, "터미널 연결이 끊겼습니다"],
    [{ kind: "exited" as const, exitCode: 0 }, "이 터미널은 종료되었습니다."],
    [{ kind: "dropped" as const }, "터미널 연결이 끊겼습니다"],
    [{ kind: "refused" as const, status: 429, message: "x" }, "이 기기에서 열 수 있는 터미널 수를 넘었습니다. 다른 터미널 화면을 닫고 다시 시도하세요."],
    [{ kind: "refused" as const, status: 410, message: "x" }, "이 터미널은 종료되었습니다."],
    [{ kind: "refused" as const, status: 403, message: "x" }, "이 기기에서는 이 터미널을 볼 수 없습니다. 데스크톱에서 터미널 권한을 확인하세요."],
  ])("words %o", (end, words) => {
    expect(remoteTerminalEndMessage(end)).toBe(words);
  });
});

async function render(element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return host;
}

describe("RemoteTerminalPane, live", () => {
  it("draws the terminal view through the phone's bridge, with the limits said under it", async () => {
    const host = fakeOpen();
    const bridge: RemoteTerminalBridge = { readScreen: vi.fn(), open: host.open };
    const pane = await render(createElement(RemoteTerminalPane, { session, bridge }));
    expect(pane.querySelector("[data-fake-terminal]")).not.toBeNull();
    expect(views.at(-1)!.bridge).toBeDefined();
    expect(views.at(-1)!.cwd).toBe("~/code");
    expect(pane.querySelector('[aria-label="화면 새로고침"]')).toBeNull();
    expect(bridge.readScreen).not.toHaveBeenCalled();
    expect(pane.textContent).toContain("입력 전송이 실패하면 실행됐는지 확정할 수 없습니다.");
    expect(pane.textContent).toContain("이미 본 화면은 권한을 거둬도 이 기기에서 지워지지 않습니다.");
  });

  it("says why a view closed and that an input's outcome is unknown, until it attaches again", async () => {
    const host = fakeOpen();
    const pane = await render(createElement(RemoteTerminalPane, { session, bridge: { readScreen: vi.fn(), open: host.open } }));
    const viewBridge = views.at(-1)!.bridge!;
    const started = viewBridge.start({ token: 1, cwd: "~/code", cols: 80, rows: 24 });
    await act(async () => host.opened[0]!.handlers.onReady({ cols: 80, rows: 24 }));
    await started;
    await act(async () => host.opened[0]!.handlers.onUncertain?.());
    expect(pane.textContent).toContain("보낸 입력 하나가 전달됐는지 확인하지 못했습니다.");
    await act(async () => host.opened[0]!.handlers.onEnd({ kind: "closed", reason: "access-removed" }));
    expect(pane.querySelector('[role="alert"]')?.textContent).toBe("터미널 권한이 바뀌어 연결을 닫았습니다.");
    const again = viewBridge.start({ token: 2, cwd: "~/code", cols: 80, rows: 24 });
    await act(async () => host.opened[1]!.handlers.onReady({ cols: 80, rows: 24 }));
    await again;
    expect(pane.querySelector('[role="alert"]')).toBeNull();
  });

  it("leaves an exit and a dropped line to the view's own words", async () => {
    const host = fakeOpen();
    const pane = await render(createElement(RemoteTerminalPane, { session, bridge: { readScreen: vi.fn(), open: host.open } }));
    const viewBridge = views.at(-1)!.bridge!;
    const started = viewBridge.start({ token: 1, cwd: "~/code", cols: 80, rows: 24 });
    await act(async () => host.opened[0]!.handlers.onReady({ cols: 80, rows: 24 }));
    await started;
    await act(async () => host.opened[0]!.handlers.onEnd({ kind: "exited", exitCode: 0 }));
    expect(pane.querySelector('[role="alert"]')).toBeNull();
  });

  it("falls back to the screen text for a host that does not stream", async () => {
    const bridge: RemoteTerminalBridge = {
      readScreen: vi.fn(async () => ({ text: "$ ls", complete: true, at: new Date(0).toISOString() })),
    };
    const pane = await render(createElement(RemoteTerminalPane, { session, bridge }));
    expect(views).toEqual([]);
    expect(bridge.readScreen).toHaveBeenCalledWith("terminal-air", 200);
    expect(pane.querySelector('[aria-label="화면 새로고침"]')).not.toBeNull();
  });
});
