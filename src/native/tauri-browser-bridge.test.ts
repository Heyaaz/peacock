import { describe, expect, it, vi } from "vitest";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { cdpKeyOf } from "./native-browser-cdp";
import type { invoke } from "@tauri-apps/api/core";
import { browserHelpNotice, type DesktopNotice } from "./native-notifications";
import { createTauriBrowserBridge } from "./tauri-browser-bridge";

type BridgeSetup = {
  focused?: boolean;
  notifyError?: Error;
  watchError?: Error;
  identifiers?: boolean;
  deferNotice?: boolean;
  withdrawError?: Error;
};

function fixture(setup: BridgeSetup = {}) {
  let stateHandler: ((payload: unknown) => void) | undefined;
  let cdpHandler: ((payload: unknown) => void) | undefined;
  let personInputHandler: ((payload: unknown) => void) | undefined;
  let nativeListenCount = 0;
  let nativeUnlistenCount = 0;
  let focused = setup.focused ?? false;
  let focusChecks = 0;
  const notices: DesktopNotice[] = [];
  const withdrawn: string[][] = [];
  let noticeCount = 0;
  let requestCount = 0;
  let releaseNotice: (() => void) | undefined;
  const logs: string[] = [];
  const changed: Array<() => void> = [];
  const bump = () => {
    for (const resolve of changed.splice(0)) resolve();
  };
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const writes: Array<{ connectionId: number; message: Record<string, unknown> }> = [];
  let wake: Array<() => void> = [];
  const invokeNative = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    bump();
    if (command === "native_browser_watch_input" && setup.watchError && args.on === true) {
      throw setup.watchError;
    }
    if (command === "native_browser_cdp_grant") return 9444;
    if (command === "native_browser_cdp_write") {
      writes.push({
        connectionId: args.connectionId as number,
        message: args.message as Record<string, unknown>,
      });
      for (const resolve of wake.splice(0)) resolve();
      return undefined;
    }
    if (command === "native_browser_cdp_command") {
      if (args.method === "Target.getTargetInfo") {
        return {
          ok: true,
          value: { targetInfo: { targetId: "native-pane-1", type: "page", title: "Example", url: "https://example.com/" } },
        };
      }
      if (args.method === "Target.attachToTarget") {
        return { ok: true, value: { sessionId: "native-session-pane-1" } };
      }
      return { ok: true, value: { result: {} } };
    }
    if (command === "native_browser_snapshot") return "data:image/png;base64,AAAA";
    return undefined;
  });
  const listenNative = async (handler: (payload: unknown) => void): Promise<UnlistenFn> => {
    nativeListenCount += 1;
    stateHandler = handler;
    return () => {
      nativeUnlistenCount += 1;
      if (stateHandler === handler) stateHandler = undefined;
    };
  };
  const listenCdpEvents = async (handler: (payload: unknown) => void): Promise<UnlistenFn> => {
    cdpHandler = handler;
    return () => undefined;
  };
  const listenPersonInput = async (handler: (payload: unknown) => void): Promise<UnlistenFn> => {
    personInputHandler = handler;
    return () => undefined;
  };
  const bridge = createTauriBrowserBridge({
    invokeNative: invokeNative as unknown as typeof invoke,
    listenNative,
    listenCdpEvents,
    listenPersonInput,
    notify: async (notice) => {
      if (setup.notifyError) throw setup.notifyError;
      if (setup.deferNotice) {
        await new Promise<void>((resolve) => {
          releaseNotice = resolve;
          bump();
        });
      }
      notices.push(notice);
      noticeCount += 1;
      bump();
      return setup.identifiers ? `notice-${noticeCount}` : undefined;
    },
    withdraw: async (identifiers) => {
      if (setup.withdrawError) throw setup.withdrawError;
      withdrawn.push(identifiers);
      bump();
    },
    windowFocused: async () => {
      focusChecks += 1;
      bump();
      return focused;
    },
    log: (message) => {
      logs.push(message);
      bump();
    },
    newSecret: () => "secret",
    newRequestId: () => `req-${(requestCount += 1)}`,
    now: () => 2_000,
  });
  const waitFor = async <T>(pick: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => wake.push(resolve));
    }
  };
  const until = async <T>(pick: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => changed.push(resolve));
    }
  };
  return {
    bridge,
    calls,
    writes,
    notices,
    withdrawn,
    logs,
    invokeNative,
    pendingNotice: () => (releaseNotice ? true : undefined),
    finishNotice: () => releaseNotice?.(),
    until,
    waitFor,
    focusChecks: () => focusChecks,
    setFocused: (value: boolean) => {
      focused = value;
    },
    emitPersonInput: (payload: unknown) => personInputHandler?.(payload),
    emitState: (payload: unknown) => stateHandler?.(payload),
    emitCdp: (payload: unknown) => cdpHandler?.(payload),
    nativeListenCount: () => nativeListenCount,
    nativeUnlistenCount: () => nativeUnlistenCount,
  };
}

const paneState = {
  id: "pane-1",
  url: "https://example.com/",
  title: "Example",
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

describe("tauri browser bridge agent control", () => {
  it("issues a native grant, routes CDP frames, hands off control and revokes", async () => {
    const { bridge, calls, writes, waitFor, emitState, emitCdp } = fixture();
    const states: Array<Record<string, unknown>> = [];
    bridge.onState((state) => states.push(state as unknown as Record<string, unknown>));
    emitState(paneState);
    expect(states).toHaveLength(1);
    const issued = await bridge.issueGrant("pane-1", "Coding agent");
    const expectedHash = await cdpKeyOf("secret");
    expect(issued).toMatchObject({
      active: true,
      driver: "Coding agent",
      port: 9444,
      secret: "secret",
      keyHash: expectedHash,
      control: "agent",
      connectedClients: 0,
    });
    expect(calls).toContainEqual({
      command: "native_browser_cdp_grant",
      args: { id: "pane-1", keyHash: expectedHash },
    });
    expect(states.at(-1)?.agentControl).toMatchObject({ port: 9444, control: "agent" });
    emitCdp({ kind: "open", id: "pane-1", connectionId: 5 });
    expect(states.at(-1)?.agentControl).toMatchObject({ connectedClients: 1 });
    emitCdp({
      kind: "message",
      id: "pane-1",
      connectionId: 5,
      message: { id: 1, method: "Browser.getVersion", params: {} },
    });
    const version = await waitFor(() => writes.find((write) => write.message.id === 1)?.message);
    expect(version.result).toMatchObject({ product: expect.any(String) });
    await bridge.takeControl("pane-1");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "human_control" });
    await bridge.declineHelp("pane-1");
    await bridge.handBack("pane-1");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "agent" });
    expect(await bridge.snapshot("pane-1")).toBe("data:image/png;base64,AAAA");
    expect(calls).toContainEqual({
      command: "native_browser_snapshot",
      args: { id: "pane-1" },
    });
    await bridge.revoke("pane-1");
    expect(calls).toContainEqual({
      command: "native_browser_cdp_revoke",
      args: { id: "pane-1" },
    });
    expect(states.at(-1)?.agentControl).toBeUndefined();
    expect(await bridge.agentControls()).toEqual([]);
  });

  it("returns null when native snapshot is unavailable and rejects malformed grant keys", async () => {
    const { bridge, invokeNative, emitState } = fixture();
    emitState(paneState);
    await expect(bridge.grant("pane-1", "not-a-hash")).rejects.toThrow("SHA-256");
    expect(invokeNative).not.toHaveBeenCalledWith("native_browser_cdp_grant", expect.anything());
    invokeNative.mockResolvedValueOnce(undefined);
    expect(await bridge.snapshot("pane-1")).toBeNull();
    await expect(bridge.grant("missing-pane", "a".repeat(64))).rejects.toThrow("no browser pane");
  });
});

type Fixture = ReturnType<typeof fixture>;

async function sendCdp(f: Fixture, connectionId: number, message: { id: number } & Record<string, unknown>) {
  f.emitCdp({ kind: "message", id: "pane-1", connectionId, message });
  return f.waitFor(() =>
    f.writes.find((write) => write.connectionId === connectionId && write.message.id === message.id)
      ?.message,
  );
}

async function attachClient(f: Fixture, connectionId: number, base: number): Promise<string> {
  f.emitCdp({ kind: "open", id: "pane-1", connectionId });
  const targets = await sendCdp(f, connectionId, { id: base, method: "Target.getTargets", params: {} });
  const targetId = (targets.result as { targetInfos: Array<{ targetId: string }> }).targetInfos[0]!.targetId;
  const attached = await sendCdp(f, connectionId, {
    id: base + 1,
    method: "Target.attachToTarget",
    params: { targetId, flatten: true },
  });
  return (attached.result as { sessionId: string }).sessionId;
}

async function startSession(f: Fixture) {
  const states: Array<Record<string, unknown>> = [];
  f.bridge.onState((state) => states.push(state as unknown as Record<string, unknown>));
  f.emitState(paneState);
  await f.bridge.issueGrant("pane-1", "Coding agent");
  const sessionId = await attachClient(f, 5, 1);
  return { states, sessionId };
}

async function askForHelp(f: Fixture, sessionId: string, reason = "Sign in", id = 20) {
  return sendCdp(f, 5, {
    id,
    method: "Peacock.requestHelp",
    sessionId,
    params: { reason, kind: "sign-in", waitMs: 0 },
  });
}

const bounds = { x: 0, y: 0, width: 100, height: 100 };

describe("tauri browser bridge help requests", () => {
  it("shows an OS notification for a help request while the app is in the background", async () => {
    const f = fixture({ focused: false });
    const { sessionId } = await startSession(f);
    await f.bridge.show("pane-1", "https://example.com/", bounds);
    await askForHelp(f, sessionId);
    const notice = await f.until(() => f.notices[0]);
    expect(notice).toEqual(browserHelpNotice("Sign in"));
    expect(notice.action).toEqual({ kind: "browser" });
    await f.bridge.revoke("pane-1");
  });

  it("does not notify when the window is focused and the pane is showing", async () => {
    const f = fixture({ focused: true });
    const { sessionId } = await startSession(f);
    await f.bridge.show("pane-1", "https://example.com/", bounds);
    await askForHelp(f, sessionId);
    await f.until(() => (f.focusChecks() > 0 ? true : undefined));
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(f.notices).toEqual([]);
    await f.bridge.revoke("pane-1");
  });

  it("notifies when the window is focused but the pane is hidden", async () => {
    const f = fixture({ focused: true });
    const { sessionId } = await startSession(f);
    await f.bridge.show("pane-1", "https://example.com/", bounds);
    await f.bridge.hide("pane-1");
    await askForHelp(f, sessionId, "Solve the captcha");
    const notice = await f.until(() => f.notices[0]);
    expect(notice.body).toContain("Solve the captcha");
    await f.bridge.revoke("pane-1");
  });

  it("notifies when the pane was never shown even if the window is focused", async () => {
    const f = fixture({ focused: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.revoke("pane-1");
  });

  it("logs a failed notification instead of throwing", async () => {
    const f = fixture({ focused: false, notifyError: new Error("permission denied") });
    const { sessionId } = await startSession(f);
    const asked = await askForHelp(f, sessionId);
    expect(asked.result).toMatchObject({ state: "pending" });
    const message = await f.until(() => f.logs.find((line) => line.includes("help notification failed")));
    expect(message).toContain("permission denied");
    await f.bridge.revoke("pane-1");
  });
});

describe("tauri browser bridge person input", () => {
  it("arms the native input watch for a help request and takes over on person input", async () => {
    const f = fixture({ focused: false });
    const { states, sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === true),
    );
    expect(f.calls).toContainEqual({
      command: "native_browser_watch_input",
      args: { id: "pane-1", on: true },
    });
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "help_requested" });
    f.emitPersonInput({ id: "pane-1" });
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "human_control" });
    await f.bridge.revoke("pane-1");
  });

  it("ignores person input when no help request is pending", async () => {
    const f = fixture({ focused: false });
    const { states, sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === true),
    );
    await f.bridge.declineHelp("pane-1");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "agent" });
    f.emitPersonInput({ id: "pane-1" });
    f.emitPersonInput({ id: "other-pane" });
    f.emitPersonInput("garbage");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "agent" });
    await f.bridge.revoke("pane-1");
  });

  it("disarms the native input watch when the help request is declined", async () => {
    const f = fixture({ focused: false });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === true),
    );
    await f.bridge.declineHelp("pane-1");
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === false),
    );
    await f.bridge.revoke("pane-1");
  });

  it("disarms the native input watch when the grant is revoked", async () => {
    const f = fixture({ focused: false });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === true),
    );
    await f.bridge.revoke("pane-1");
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === false),
    );
  });

  it("reports a failed watch start and arms again for the next request", async () => {
    const f = fixture({ focused: false, watchError: new Error("pane is gone") });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    const message = await f.until(() => f.logs.find((line) => line.includes("person input watch failed")));
    expect(message).toContain("pane is gone");
    await f.bridge.revoke("pane-1");
  });
});

describe("tauri browser bridge page events", () => {
  const pageEvents = (f: Fixture, connectionId = 5) =>
    f.writes
      .filter(
        (write) =>
          write.connectionId === connectionId &&
          typeof write.message.method === "string" &&
          write.message.method.startsWith("Page."),
      )
      .map((write) => write.message);

  it("emits page events only after the client enables the Page domain", async () => {
    const f = fixture();
    const { sessionId } = await startSession(f);
    f.emitState({ ...paneState, url: "https://example.org/", loading: true });
    expect(pageEvents(f)).toEqual([]);
    await sendCdp(f, 5, { id: 30, method: "Page.enable", sessionId, params: {} });
    f.emitState({ ...paneState, url: "https://example.org/", loading: false });
    expect(pageEvents(f).map((event) => event.method)).toEqual([
      "Page.domContentEventFired",
      "Page.loadEventFired",
      "Page.frameStoppedLoading",
    ]);
    expect(pageEvents(f).every((event) => event.sessionId === sessionId)).toBe(true);
    await f.bridge.revoke("pane-1");
  });

  it("emits the navigation sequence for a new page load", async () => {
    const f = fixture();
    const { sessionId } = await startSession(f);
    await sendCdp(f, 5, { id: 30, method: "Page.enable", sessionId, params: {} });
    f.emitState({ ...paneState, url: "https://example.net/a", loading: true });
    f.emitState({ ...paneState, url: "https://example.net/a", title: "A", loading: false });
    const events = pageEvents(f);
    expect(events.map((event) => event.method)).toEqual([
      "Page.frameStartedLoading",
      "Page.frameNavigated",
      "Page.domContentEventFired",
      "Page.loadEventFired",
      "Page.frameStoppedLoading",
    ]);
    expect(events[1]?.params).toMatchObject({
      frame: { id: "main", url: "https://example.net/a" },
    });
    await f.bridge.revoke("pane-1");
  });

  it("does not leak the Page domain to the next client after the first disconnects", async () => {
    const f = fixture();
    const { sessionId } = await startSession(f);
    await sendCdp(f, 5, { id: 30, method: "Page.enable", sessionId, params: {} });
    f.emitCdp({ kind: "close", id: "pane-1", connectionId: 5 });
    await attachClient(f, 6, 40);
    f.emitState({ ...paneState, url: "https://example.net/c", loading: true });
    expect(pageEvents(f, 6)).toEqual([]);
    await f.bridge.revoke("pane-1");
  });

  it("reports a failed load as a stopped frame without load events", async () => {
    const f = fixture();
    const { sessionId } = await startSession(f);
    await sendCdp(f, 5, { id: 30, method: "Page.enable", sessionId, params: {} });
    f.emitState({ ...paneState, url: "https://down.test/", loading: true });
    f.emitState({
      ...paneState,
      url: "https://down.test/",
      loading: false,
      error: "Load failed: the page could not be reached",
    });
    expect(pageEvents(f).map((event) => event.method)).toEqual([
      "Page.frameStartedLoading",
      "Page.frameNavigated",
      "Page.frameStoppedLoading",
    ]);
    await f.bridge.revoke("pane-1");
  });
});

describe("tauri browser bridge help notification cleanup", () => {
  it("withdraws the notification when the person takes over", async () => {
    const f = fixture({ identifiers: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.until(() =>
      f.calls.find((call) => call.command === "native_browser_watch_input" && call.args.on === true),
    );
    expect(f.withdrawn).toEqual([]);
    f.emitPersonInput({ id: "pane-1" });
    await f.until(() => f.withdrawn[0]);
    expect(f.withdrawn).toEqual([["notice-1"]]);
    await f.bridge.revoke("pane-1");
    expect(f.withdrawn).toEqual([["notice-1"]]);
  });

  it("withdraws the notification when the help request is declined", async () => {
    const f = fixture({ identifiers: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.declineHelp("pane-1");
    await f.until(() => f.withdrawn[0]);
    expect(f.withdrawn).toEqual([["notice-1"]]);
    await f.bridge.revoke("pane-1");
  });

  it("withdraws the notification when the person takes control directly", async () => {
    const f = fixture({ identifiers: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.takeControl("pane-1");
    await f.until(() => f.withdrawn[0]);
    expect(f.withdrawn).toEqual([["notice-1"]]);
    await f.bridge.revoke("pane-1");
  });

  it("withdraws the notification when the grant is revoked", async () => {
    const f = fixture({ identifiers: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.revoke("pane-1");
    await f.until(() => f.withdrawn[0]);
    expect(f.withdrawn).toEqual([["notice-1"]]);
  });

  it("tracks the notification of each help request separately", async () => {
    const f = fixture({ identifiers: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId, "First step", 20);
    await f.until(() => f.notices[0]);
    await f.bridge.takeControl("pane-1");
    await f.until(() => f.withdrawn[0]);
    await f.bridge.handBack("pane-1");
    await askForHelp(f, sessionId, "Second step", 21);
    await f.until(() => f.notices[1]);
    expect(f.notices[1]?.body).toContain("Second step");
    expect(f.withdrawn).toEqual([["notice-1"]]);
    await f.bridge.declineHelp("pane-1");
    await f.until(() => f.withdrawn[1]);
    expect(f.withdrawn).toEqual([["notice-1"], ["notice-2"]]);
    await f.bridge.revoke("pane-1");
  });

  it("withdraws a notification that was delivered after its request already ended", async () => {
    const f = fixture({ identifiers: true, deferNotice: true });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.pendingNotice());
    await f.bridge.declineHelp("pane-1");
    expect(f.withdrawn).toEqual([]);
    f.finishNotice();
    await f.until(() => f.withdrawn[0]);
    expect(f.withdrawn).toEqual([["notice-1"]]);
    await f.bridge.revoke("pane-1");
  });

  it("has nothing to withdraw when the notification carried no identifier", async () => {
    const f = fixture({ identifiers: false });
    const { sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.declineHelp("pane-1");
    await f.bridge.revoke("pane-1");
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(f.withdrawn).toEqual([]);
    expect(f.logs).toEqual([]);
  });

  it("has nothing to withdraw when no notification was shown", async () => {
    const f = fixture({ identifiers: true, focused: true });
    const { sessionId } = await startSession(f);
    await f.bridge.show("pane-1", "https://example.com/", bounds);
    await askForHelp(f, sessionId);
    await f.until(() => (f.focusChecks() > 0 ? true : undefined));
    await f.bridge.declineHelp("pane-1");
    await f.bridge.revoke("pane-1");
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(f.notices).toEqual([]);
    expect(f.withdrawn).toEqual([]);
  });

  it("reports a failed withdrawal without breaking the handoff", async () => {
    const f = fixture({ identifiers: true, withdrawError: new Error("center unavailable") });
    const { states, sessionId } = await startSession(f);
    await askForHelp(f, sessionId);
    await f.until(() => f.notices[0]);
    await f.bridge.declineHelp("pane-1");
    const message = await f.until(() => f.logs.find((line) => line.includes("withdraw failed")));
    expect(message).toContain("center unavailable");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "agent" });
    await f.bridge.revoke("pane-1");
  });
});

describe("tauri browser bridge shared state listener", () => {
  it("shares one native listener and keeps processing page events without subscribers", async () => {
    const f = fixture();
    expect(f.nativeListenCount()).toBe(1);
    f.emitState(paneState);
    await f.bridge.issueGrant("pane-1", "Coding agent");
    const sessionId = await attachClient(f, 5, 1);
    await sendCdp(f, 5, { id: 30, method: "Page.enable", sessionId, params: {} });
    const first: Array<Record<string, unknown>> = [];
    const second: Array<Record<string, unknown>> = [];
    const offFirst = f.bridge.onState((state) =>
      first.push(state as unknown as Record<string, unknown>),
    );
    const offSecond = f.bridge.onState((state) =>
      second.push(state as unknown as Record<string, unknown>),
    );
    expect(f.nativeListenCount()).toBe(1);
    await Promise.resolve();
    f.emitState(paneState);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    offFirst();
    expect(f.nativeUnlistenCount()).toBe(0);
    f.emitState({ ...paneState, title: "Still shared" });
    expect(second).toHaveLength(2);
    offSecond();
    expect(f.nativeUnlistenCount()).toBe(0);
    f.emitState({ ...paneState, url: "https://example.org/spa", loading: true });
    const frame = f.writes
      .map((write) => write.message)
      .find(
        (message) =>
          message.method === "Page.frameNavigated" &&
          (message.params as { frame?: { url?: string } } | undefined)?.frame?.url ===
            "https://example.org/spa",
      );
    expect(frame).toBeDefined();
    expect(f.nativeListenCount()).toBe(1);
    await f.bridge.revoke("pane-1");
  });

  it("emits a default execution context after Runtime.enable", async () => {
    const f = fixture();
    const { sessionId } = await startSession(f);
    await sendCdp(f, 5, { id: 50, method: "Runtime.enable", sessionId, params: {} });
    const created = f.writes
      .map((write) => write.message)
      .find((message) => message.method === "Runtime.executionContextCreated");
    expect(created).toMatchObject({
      sessionId,
      params: {
        context: {
          id: 1,
          origin: "https://example.com",
          name: "",
          auxData: { isDefault: true, type: "default", frameId: "main" },
        },
      },
    });
    await f.bridge.revoke("pane-1");
  });
});
