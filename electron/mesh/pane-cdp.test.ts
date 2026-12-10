import { createConnection, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CdpError, HUMAN_CONTROL_CODE, routeOf } from "./pane-cdp-policy.js";
import { PaneCdpGateway, keyOf, type PaneContents } from "./pane-cdp.js";
import type { DebuggerListener } from "./pane-cdp-session.js";
import { terminalAgentSession } from "../terminal-session-row.js";

function createFakePaneContents(initialUrl = "https://example.com", initialTitle = "Example") {
  let attached = false;
  let url = initialUrl;
  let title = initialTitle;
  const listeners = new Set<DebuggerListener>();
  const detachListeners = new Set<() => void>();
  // a method named here answers only when its gate is opened: a command still in flight
  const gates = new Map<string, Promise<void>>();
  // each session the pane opens has its own id, so two of them can be told apart
  let opened = 0;
  const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    const gate = gates.get(method);
    if (gate) {
      gates.delete(method);
      await gate;
    }
    if (method === "Target.getTargetInfo") {
      return { targetInfo: { targetId: "REAL_TARGET_1" } };
    }
    if (method === "Target.attachToTarget") {
      opened += 1;
      return { sessionId: `REAL_SESSION_${opened}` };
    }
    if (method === "Target.detachFromTarget") {
      return {};
    }
    if (method === "Runtime.evaluate" && sessionId?.startsWith("REAL_SESSION_")) {
      return { result: { type: "string", value: `eval:${String(params?.expression ?? "")}` } };
    }
    if (method === "Page.navigate" && sessionId === "REAL_SESSION_1") {
      url = String(params?.url ?? url);
      return { frameId: "FRAME_1" };
    }
    return {};
  });

  const pane: PaneContents = {
    debugger: {
      attach: vi.fn(() => {
        attached = true;
      }),
      detach: vi.fn(() => {
        attached = false;
        for (const fn of [...detachListeners]) {
          detachListeners.delete(fn);
          fn();
        }
      }),
      isAttached: () => attached,
      once: (_event, listener) => {
        detachListeners.add(listener);
      },
      on: (_event, listener) => {
        listeners.add(listener);
      },
      off: (_event, listener) => {
        listeners.delete(listener);
      },
      sendCommand: sendCommand as PaneContents["debugger"]["sendCommand"],
    },
    getURL: () => url,
    getTitle: () => title,
    isDestroyed: () => false,
  };

  return {
    pane,
    sendCommand,
    setTitle: (next: string) => {
      title = next;
    },
    setPage: (nextUrl: string, nextTitle: string) => {
      url = nextUrl;
      title = nextTitle;
    },
    /** Holds the next `method` call until the returned function is called; given an error, the call fails with it. */
    hold: (method: string): ((error?: Error) => void) => {
      let open = (_error?: Error): void => undefined;
      gates.set(
        method,
        new Promise<void>((resolve, reject) => {
          open = (error) => (error ? reject(error) : resolve());
        }),
      );
      return (error) => open(error);
    },
    /** An event from the pane's debugger, on real session `sessionId`. */
    emit: (method: string, params: Record<string, unknown>, sessionId: string) => {
      for (const listener of [...listeners]) listener({}, method, params, sessionId);
    },
    triggerDetach: () => {
      attached = false;
      for (const fn of [...detachListeners]) {
        detachListeners.delete(fn);
        fn();
      }
    },
  };
}

class NulCdpClient {
  readonly socket: Socket;
  private buf = Buffer.alloc(0);
  private readonly queue: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = [];

  constructor(port: number) {
    this.socket = createConnection({ host: "127.0.0.1", port });
    this.socket.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (let end = this.buf.indexOf(0); end !== -1; end = this.buf.indexOf(0)) {
        const msg = JSON.parse(this.buf.subarray(0, end).toString("utf8")) as Record<string, unknown>;
        this.buf = this.buf.subarray(end + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter(msg);
        else this.queue.push(msg);
      }
    });
  }

  send(msg: Record<string, unknown>): void {
    this.socket.write(Buffer.concat([Buffer.from(JSON.stringify(msg)), Buffer.of(0)]));
  }

  next(): Promise<Record<string, unknown>> {
    const existing = this.queue.shift();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const onClose = () => reject(new Error("socket closed"));
      this.socket.once("close", onClose);
      this.waiters.push((msg) => {
        this.socket.off("close", onClose);
        resolve(msg);
      });
    });
  }

  /** The next message `match` accepts; the ones before it are returned too, in order. */
  async until(
    match: (msg: Record<string, unknown>) => boolean,
  ): Promise<{ msg: Record<string, unknown>; before: Array<Record<string, unknown>> }> {
    const before: Array<Record<string, unknown>> = [];
    for (;;) {
      const msg = await this.next();
      if (match(msg)) return { msg, before };
      before.push(msg);
    }
  }

  /** Sends a command and resolves its reply, with the events that came first. */
  async call(
    id: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ msg: Record<string, unknown>; before: Array<Record<string, unknown>> }> {
    this.send({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) });
    return this.until((msg) => msg.id === id);
  }

  closed(): Promise<void> {
    if (this.socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => this.socket.once("close", () => resolve()));
  }

  close(): void {
    this.socket.destroy();
  }
}

/** A client past its hello, attached to the pane's one page; returns its outward session id. */
async function attachedClient(port: number, secret: string): Promise<{ client: NulCdpClient; sessionId: string }> {
  const client = new NulCdpClient(port);
  client.send({ secret });
  const targets = await client.call(1, "Target.getTargets");
  const targetId = (targets.msg.result as { targetInfos: Array<{ targetId: string }> }).targetInfos[0]!.targetId;
  const attached = await client.call(2, "Target.attachToTarget", { targetId, flatten: true });
  return { client, sessionId: (attached.msg.result as { sessionId: string }).sessionId };
}

const resultOf = (msg: Record<string, unknown>): Record<string, unknown> => msg.result as Record<string, unknown>;

describe("pane-cdp-policy", () => {
  it("emulates browser/target inspection, allows safe page methods, and blocks cookies/file/non-http", () => {
    expect(routeOf("Browser.getVersion", {}, false)).toBe("emulate");
    expect(routeOf("Target.getTargets", {}, false)).toBe("emulate");
    expect(routeOf("Browser.close", {}, false)).toBeInstanceOf(CdpError);
    expect(routeOf("Network.getAllCookies", {}, false)).toBeInstanceOf(CdpError);

    expect(routeOf("Runtime.evaluate", { expression: "1+1" }, true)).toBe("forward");
    expect(routeOf("Page.captureScreenshot", {}, true)).toBe("forward");
    expect(routeOf("Page.navigate", { url: "https://example.com" }, true)).toBe("forward");
    expect(routeOf("Page.navigate", { url: "file:///etc/passwd" }, true)).toBeInstanceOf(CdpError);
    expect(routeOf("Page.navigate", { url: "javascript:alert(1)" }, true)).toBeInstanceOf(CdpError);
    expect(routeOf("Network.getCookies", {}, true)).toBeInstanceOf(CdpError);
    expect(routeOf("DOM.setFileInputFiles", {}, true)).toBeInstanceOf(CdpError);
    expect(routeOf("Page.close", {}, true)).toBe("emulate");
  });

  it("answers Peacock's own commands with or without a page session, and nothing else under Peacock.*", () => {
    expect(routeOf("Peacock.requestHelp", {}, false)).toBe("emulate");
    expect(routeOf("Peacock.requestHelp", {}, true)).toBe("emulate");
    expect(routeOf("Peacock.helpStatus", {}, true)).toBe("emulate");
    expect(routeOf("Peacock.takeControl", {}, false)).toBeInstanceOf(CdpError);
    expect(routeOf("Peacock.takeControl", {}, true)).toBeInstanceOf(CdpError);
  });
});

describe("PaneCdpGateway", () => {
  const gateways: PaneCdpGateway[] = [];

  afterEach(async () => {
    for (const gw of gateways.splice(0)) {
      await gw.stop();
    }
  });

  it("authenticates secret, scopes agent to one opaque target, enforces policy, and revokes on Take back", async () => {
    const fake = createFakePaneContents("https://localhost:5173", "Dev App");
    const changes: string[] = [];
    const gateway = new PaneCdpGateway(
      (id) => (id === "pane-1" ? fake.pane : undefined),
      (id) => changes.push(id),
    );
    gateways.push(gateway);

    const issued = await gateway.issueGrant("pane-1", "Claude Code");
    expect(issued.port).toBeGreaterThan(0);
    expect(issued.keyHash).toBe(keyOf(issued.secret));
    expect(gateway.granted("pane-1")).toBe(true);

    // Wrong secret is rejected immediately
    const badClient = new NulCdpClient(issued.port);
    const badClosed = new Promise<void>((resolve) => badClient.socket.once("close", () => resolve()));
    badClient.send({ secret: "wrong-secret" });
    await badClosed;

    // Valid secret opens scoped CDP session
    const client = new NulCdpClient(issued.port);
    client.send({ secret: issued.secret });
    client.send({ id: 1, method: "Browser.getVersion" });
    const ver = await client.next();
    expect(ver).toMatchObject({ id: 1, result: { product: "Peacock/BrowserPane" } });

    client.send({ id: 2, method: "Target.getTargets" });
    const targets = await client.next();
    const targetInfos = (targets.result as { targetInfos: Array<{ targetId: string; url: string }> }).targetInfos;
    expect(targetInfos).toHaveLength(1);
    expect(targetInfos[0]?.url).toBe("https://localhost:5173");
    const opaqueTargetId = targetInfos[0]!.targetId;
    expect(opaqueTargetId).not.toBe("REAL_TARGET_1");

    client.send({ id: 3, method: "Target.attachToTarget", params: { targetId: opaqueTargetId, flatten: true } });
    const attachedEvent = await client.next();
    expect(attachedEvent.method).toBe("Target.attachedToTarget");
    const attachedReply = await client.next();
    const sessionId = (attachedReply.result as { sessionId: string }).sessionId;
    expect(sessionId).not.toBe("REAL_SESSION_1");

    // Allowed page method forwards to real session
    client.send({ id: 4, sessionId, method: "Runtime.evaluate", params: { expression: "document.title" } });
    const evalReply = await client.next();
    expect(evalReply).toMatchObject({ id: 4, sessionId, result: { result: { value: "eval:document.title" } } });

    // Blocked cookie read & non-http navigate are refused
    client.send({ id: 5, sessionId, method: "Network.getCookies" });
    const cookieReply = await client.next();
    expect(cookieReply.error).toMatchObject({ code: -32601 });

    client.send({ id: 6, sessionId, method: "Page.navigate", params: { url: "file:///etc/hosts" } });
    const fileNavReply = await client.next();
    expect(fileNavReply.error).toMatchObject({ code: -32000 });

    // Take back (revoke) disconnects client and detaches debugger
    const clientClosed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
    gateway.revoke("pane-1");
    await clientClosed;
    expect(gateway.granted("pane-1")).toBe(false);
    expect(fake.pane.debugger.isAttached()).toBe(false);
    expect(changes.includes("pane-1")).toBe(true);
  });

  it("automatically revokes grant when DevTools detaches the debugger", async () => {
    const fake = createFakePaneContents();
    const gateway = new PaneCdpGateway((id) => (id === "pane-2" ? fake.pane : undefined));
    gateways.push(gateway);

    const issued = await gateway.issueGrant("pane-2");
    const client = new NulCdpClient(issued.port);
    client.send({ secret: issued.secret });
    client.send({ id: 1, method: "Browser.getVersion" });
    await client.next();

    const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
    fake.triggerDetach();
    await closed;
    expect(gateway.granted("pane-2")).toBe(false);
  });
});

describe("PaneCdpGateway handoff (#242)", () => {
  const gateways: PaneCdpGateway[] = [];
  const clients: NulCdpClient[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.close();
    for (const gw of gateways.splice(0)) await gw.stop();
  });

  function setup(options: ConstructorParameters<typeof PaneCdpGateway>[2] = {}) {
    const fake = createFakePaneContents("https://app.example.com/start", "Start");
    const helped: string[] = [];
    const gateway = new PaneCdpGateway(
      (id) => (id === "pane-h" ? fake.pane : undefined),
      () => undefined,
      { ...options, onHelpRequested: (_id, request) => helped.push(request.id) },
    );
    gateways.push(gateway);
    return { fake, gateway, helped };
  }

  function connect(port: number, secret: string): NulCdpClient {
    const client = new NulCdpClient(port);
    clients.push(client);
    client.send({ secret });
    return client;
  }

  async function attached(port: number, secret: string) {
    const result = await attachedClient(port, secret);
    clients.push(result.client);
    return result;
  }

  const targetIdOf = (msg: Record<string, unknown>): string =>
    (resultOf(msg).targetInfos as Array<{ targetId: string }>)[0]!.targetId;
  const isControlChanged = (msg: Record<string, unknown>): boolean => msg.method === "Peacock.controlChanged";
  /**
   * Every frame the client sent before this one has been handled: frames are taken in order, and a
   * held reply registers before the next frame is read. Its reply comes back over the socket, so
   * whatever the gateway set off in the same turn has run by then too.
   */
  const handled = (client: NulCdpClient, id: number) => client.call(id, "Browser.getVersion");
  /** Timers and the clock in the test's hands (sockets stay real); set before the gateway is made. */
  const useFakeClock = (): void => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.parse("2026-12-10T00:00:00.000Z") });
  };
  const detachCalls = (fake: ReturnType<typeof createFakePaneContents>, real: string): number =>
    fake.sendCommand.mock.calls.filter(
      ([method, params]) => method === "Target.detachFromTarget" && params?.sessionId === real,
    ).length;

  it("keeps a request on the grant across reconnects, then hands the page back with reattach", async () => {
    const { fake, gateway, helped } = setup();
    const issued = await gateway.issueGrant("pane-h");

    const first = connect(issued.port, issued.secret);
    const asked = await first.call(1, "Peacock.requestHelp", {
      reason: "Sign in\n   with \u202eGoogle",
      kind: "sign-in",
    });
    const requestId = resultOf(asked.msg).requestId as string;
    expect(resultOf(asked.msg)).toMatchObject({ state: "pending", control: "help_requested" });
    expect(gateway.grantInfo("pane-h")).toMatchObject({
      control: "help_requested",
      request: {
        id: requestId,
        reason: "Sign in with Google",
        kind: "sign-in",
        url: "https://app.example.com/start",
        title: "Start",
        state: "pending",
      },
    });
    expect(helped).toEqual([requestId]);
    first.close();

    // a short-lived client that comes back picks the same request up
    const second = connect(issued.port, issued.secret);
    const status = await second.call(1, "Peacock.helpStatus", { requestId });
    expect(resultOf(status.msg)).toMatchObject({ requestId, state: "pending" });

    second.send({ id: 2, method: "Peacock.helpStatus", params: { requestId, waitMs: 5_000 } });
    await handled(second, 20);
    expect(gateway.takeControl("pane-h")).toBe(true);
    const taken = await second.until((msg) => msg.id === 2);
    expect(resultOf(taken.msg)).toMatchObject({ requestId, state: "human_control", control: "human_control" });
    expect(taken.before).toContainEqual(
      expect.objectContaining({
        method: "Peacock.controlChanged",
        params: expect.objectContaining({ control: "human_control", requestId }),
      }),
    );

    fake.setPage("https://app.example.com/home", "Home");
    expect(gateway.handBack("pane-h")).toBe(true);
    const back = await second.until(isControlChanged);
    expect(back.msg.params).toMatchObject({
      control: "agent",
      requestId,
      state: "ended",
      outcome: "handed-back",
      reattach: true,
      url: "https://app.example.com/home",
      title: "Home",
    });
    const ended = await second.call(3, "Peacock.helpStatus", { requestId });
    expect(resultOf(ended.msg)).toMatchObject({
      outcome: "handed-back",
      reattach: true,
      url: "https://app.example.com/home",
    });

    // the page is the agent's again
    const targets = await second.call(4, "Target.getTargets");
    const again = await second.call(5, "Target.attachToTarget", { targetId: targetIdOf(targets.msg), flatten: true });
    expect(resultOf(again.msg).sessionId).toEqual(expect.any(String));
  });

  it("joins a second request, from any connection, to the open one", async () => {
    const { gateway, helped } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    const a = await client.call(1, "Peacock.requestHelp", { reason: "Solve the captcha", kind: "captcha" });
    const b = await client.call(2, "Peacock.requestHelp", { reason: "Something else", kind: "other" });
    expect(resultOf(b.msg).requestId).toBe(resultOf(a.msg).requestId);
    expect(b.before.filter(isControlChanged)).toEqual([]);

    const other = connect(issued.port, issued.secret);
    const c = await other.call(1, "Peacock.requestHelp", { reason: "Again" });
    expect(resultOf(c.msg).requestId).toBe(resultOf(a.msg).requestId);
    expect(gateway.grantInfo("pane-h")?.request).toMatchObject({ reason: "Solve the captcha", kind: "captcha" });
    expect(helped).toHaveLength(1);
  });

  it("takes the page off the agent the moment it asks, and gives it back on a decline", async () => {
    const { fake, gateway } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const { client, sessionId } = await attached(issued.port, issued.secret);
    const targetId = targetIdOf((await client.call(3, "Target.getTargets")).msg);

    // before the request, the page's events reach the agent
    fake.emit("Network.requestWillBeSent", { requestId: "n1", request: { postData: "q=1" } }, "REAL_SESSION_1");
    const seen = await client.until((msg) => msg.method === "Network.requestWillBeSent");
    expect(seen.msg.sessionId).toBe(sessionId);

    const asked = await client.call(4, "Peacock.requestHelp", { reason: "Sign in", kind: "sign-in" });
    expect(asked.before.map((msg) => msg.method)).toEqual(["Target.detachedFromTarget", "Peacock.controlChanged"]);
    expect(asked.before[0]!.params).toMatchObject({ sessionId, targetId });
    expect(asked.before[1]!.params).toMatchObject({ control: "help_requested", state: "pending" });
    expect(detachCalls(fake, "REAL_SESSION_1")).toBe(1);

    // what the person types before pressing 제어하기 does not reach the agent
    fake.setPage("https://accounts.example.com/login", "Sign in");
    fake.emit("Network.requestWillBeSent", { requestId: "n2", request: { postData: "password=hunter2" } }, "REAL_SESSION_1");
    fake.emit("Input.dragIntercepted", {}, "REAL_SESSION_1");
    const evaluate = await client.call(5, "Runtime.evaluate", { expression: "document.title" }, sessionId);
    expect(evaluate.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    const reattach = await client.call(6, "Target.attachToTarget", { targetId, flatten: true });
    expect(reattach.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    const frozen = await client.call(7, "Target.getTargets");
    expect((resultOf(frozen.msg).targetInfos as unknown[])[0]).toMatchObject({
      url: "https://app.example.com/start",
      title: "Start",
      attached: false,
    });
    expect([...evaluate.before, ...reattach.before, ...frozen.before]).toEqual([]);
    expect(gateway.grantInfo("pane-h")?.control).toBe("help_requested");

    expect(gateway.declineHelp("pane-h")).toBe(true);
    const declined = await client.until(isControlChanged);
    expect(declined.msg.params).toMatchObject({
      control: "agent",
      outcome: "declined",
      reattach: true,
      url: "https://accounts.example.com/login",
      title: "Sign in",
    });
    const again = await client.call(8, "Target.attachToTarget", { targetId, flatten: true });
    expect(resultOf(again.msg).sessionId).toEqual(expect.any(String));
  });

  it("lets go of the agent's sessions and refuses attach and forward with -32010 while a person holds the page", async () => {
    const { fake, gateway, helped } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const { client, sessionId } = await attached(issued.port, issued.secret);
    const targetId = targetIdOf((await client.call(3, "Target.getTargets")).msg);

    expect(gateway.takeControl("pane-h")).toBe(true);
    expect(gateway.takeControl("pane-h")).toBe(false);
    const detached = await client.until((msg) => msg.method === "Target.detachedFromTarget");
    expect(detached.msg.params).toMatchObject({ sessionId, targetId });
    const changed = await client.until(isControlChanged);
    expect(changed.msg.params).toMatchObject({ control: "human_control" });
    expect(changed.msg.params).not.toHaveProperty("requestId");
    expect(detachCalls(fake, "REAL_SESSION_1")).toBe(1);
    expect(gateway.grantInfo("pane-h")?.control).toBe("human_control");

    // what the person does is not what the agent's target list shows
    fake.setPage("https://accounts.example.com/login?step=password", "Sign in");
    const evaluate = await client.call(4, "Runtime.evaluate", { expression: "document.title" }, sessionId);
    expect(evaluate.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    const reattach = await client.call(5, "Target.attachToTarget", { targetId, flatten: true });
    expect(reattach.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    const frozen = await client.call(6, "Target.getTargets");
    expect((resultOf(frozen.msg).targetInfos as unknown[])[0]).toMatchObject({
      url: "https://app.example.com/start",
      title: "Start",
      attached: false,
    });
    expect(fake.sendCommand.mock.calls.filter(([method]) => method === "Runtime.evaluate")).toEqual([]);

    // Peacock's own commands still answer, even on the session that was let go; the request starts
    // taken, and nobody is told of it: the person already has the page
    const asked = await client.call(7, "Peacock.requestHelp", { reason: "Waiting for you" }, sessionId);
    expect(resultOf(asked.msg)).toMatchObject({ state: "human_control", control: "human_control" });
    expect(helped).toEqual([]);

    expect(gateway.handBack("pane-h")).toBe(true);
    const back = await client.until(isControlChanged);
    expect(back.msg.params).toMatchObject({
      control: "agent",
      reattach: true,
      outcome: "handed-back",
      url: "https://accounts.example.com/login?step=password",
    });
    const live = await client.call(8, "Target.getTargets");
    expect((resultOf(live.msg).targetInfos as unknown[])[0]).toMatchObject({
      url: "https://accounts.example.com/login?step=password",
    });
    const again = await client.call(9, "Target.attachToTarget", { targetId, flatten: true });
    expect(resultOf(again.msg).sessionId).toEqual(expect.any(String));
    expect(resultOf(again.msg).sessionId).not.toBe(sessionId);
  });

  it("tells the agent its nested sessions are gone first, under the page session they belonged to", async () => {
    const { fake, gateway } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const { client, sessionId } = await attached(issued.port, issued.secret);
    fake.emit(
      "Target.attachedToTarget",
      { sessionId: "REAL_NESTED_1", targetInfo: { type: "iframe" }, waitingForDebugger: false },
      "REAL_SESSION_1",
    );
    const nestedAttach = await client.until((msg) => msg.method === "Target.attachedToTarget");
    expect(nestedAttach.msg.sessionId).toBe(sessionId);
    const nested = (nestedAttach.msg.params as { sessionId: string }).sessionId;
    expect(nested).not.toBe("REAL_NESTED_1");

    gateway.takeControl("pane-h");
    const first = await client.until((msg) => msg.method === "Target.detachedFromTarget");
    expect(first.msg).toMatchObject({ params: { sessionId: nested }, sessionId });
    const second = await client.until((msg) => msg.method === "Target.detachedFromTarget");
    expect(second.msg.params).toMatchObject({ sessionId });
    expect(second.msg).not.toHaveProperty("sessionId", sessionId);
    const onNested = await client.call(4, "Runtime.evaluate", { expression: "1" }, nested);
    expect(onNested.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    // the iframe's own events stop too
    fake.emit("Runtime.consoleAPICalled", { type: "log", args: [] }, "REAL_NESTED_1");
    const after = await client.call(5, "Browser.getVersion");
    expect(after.before.filter((msg) => msg.method === "Runtime.consoleAPICalled")).toEqual([]);
  });

  it("ends a command still running when the page is held at once, whatever it does later", async () => {
    const { fake, gateway } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const { client, sessionId } = await attached(issued.port, issued.secret);
    const targetId = targetIdOf((await client.call(3, "Target.getTargets")).msg);

    // one that answers late, one that fails late, and one whose detached session never answers
    const answerLate = fake.hold("Runtime.evaluate");
    client.send({ id: 4, sessionId, method: "Runtime.evaluate", params: { expression: "location.href" } });
    const failLate = fake.hold("Page.reload");
    client.send({ id: 5, sessionId, method: "Page.reload" });
    fake.hold("Page.captureScreenshot");
    client.send({ id: 6, sessionId, method: "Page.captureScreenshot" });
    // and a second session opening at the same moment
    const openLate = fake.hold("Target.attachToTarget");
    client.send({ id: 7, method: "Target.attachToTarget", params: { targetId, flatten: true } });
    await handled(client, 30);
    expect(fake.sendCommand.mock.calls.filter(([method]) => method === "Runtime.evaluate")).toHaveLength(1);
    expect(fake.sendCommand.mock.calls.filter(([method]) => method === "Page.captureScreenshot")).toHaveLength(1);
    expect(fake.sendCommand.mock.calls.filter(([method]) => method === "Target.attachToTarget")).toHaveLength(2);

    gateway.takeControl("pane-h");
    for (const id of [4, 5, 6, 7]) {
      const reply = await client.until((msg) => msg.id === id);
      expect(reply.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
      expect(reply.msg).not.toHaveProperty("result");
      expect(reply.before.filter((msg) => msg.method === "Target.attachedToTarget")).toEqual([]);
    }
    answerLate();
    failLate(new Error("Inspected target navigated or closed"));
    openLate();
    const quiet = await handled(client, 8);
    expect(quiet.before).toEqual([]);
    // the session that opened after all (the second one) is let go, apart from the first
    expect(detachCalls(fake, "REAL_SESSION_2")).toBe(1);
    expect(detachCalls(fake, "REAL_SESSION_1")).toBe(1);
  });

  it("ends the request with the grant: revoking closes its clients and a new grant starts clean", async () => {
    const { gateway } = setup();
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    const asked = await client.call(1, "Peacock.requestHelp", { reason: "Log in" });
    const requestId = resultOf(asked.msg).requestId as string;
    gateway.takeControl("pane-h");

    // to the agent, the connection closing is the revoke
    const closed = client.closed();
    gateway.revoke("pane-h");
    await closed;
    expect(gateway.grantInfo("pane-h")).toBeUndefined();
    expect(gateway.takeControl("pane-h")).toBe(false);

    const again = await gateway.issueGrant("pane-h");
    const info = gateway.grantInfo("pane-h");
    expect(info).toMatchObject({ control: "agent" });
    expect(info).not.toHaveProperty("request");
    expect(gateway.agentControls()).toEqual([{ id: "pane-h", agentControl: info }]);
    const fresh = connect(again.port, again.secret);
    const stale = await fresh.call(1, "Peacock.helpStatus", { requestId });
    expect(stale.msg.error).toMatchObject({ code: -32602 });
    const { sessionId } = await attached(again.port, again.secret);
    expect(sessionId).toEqual(expect.any(String));
  });

  it("lets go of held replies and timers when a grant is replaced or the gateway stops", async () => {
    useFakeClock();
    const { gateway } = setup({ now: () => Date.now() });
    for (const end of ["replace", "stop"] as const) {
      const issued = await gateway.issueGrant("pane-h");
      const client = connect(issued.port, issued.secret);
      const asked = await client.call(1, "Peacock.requestHelp", { reason: "Log in" });
      const requestId = resultOf(asked.msg).requestId as string;
      client.send({ id: 2, method: "Peacock.helpStatus", params: { requestId, waitMs: 60_000 } });
      await handled(client, 3);
      // the request's timeout and the held reply
      expect(vi.getTimerCount()).toBe(2);
      const closed = client.closed();
      if (end === "replace") await gateway.issueGrant("pane-h");
      else await gateway.stop();
      await closed;
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("times out a request nobody answers, but never one a person has taken", async () => {
    useFakeClock();
    const { fake, gateway } = setup({ timing: { responseMs: 60_000 }, now: () => Date.now() });
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    const first = await client.call(1, "Peacock.requestHelp", { reason: "Anyone?" });
    const firstId = resultOf(first.msg).requestId as string;
    fake.setPage("https://app.example.com/after", "After");
    vi.advanceTimersByTime(59_999);
    expect(gateway.grantInfo("pane-h")?.control).toBe("help_requested");
    vi.advanceTimersByTime(1);
    expect(gateway.grantInfo("pane-h")).toMatchObject({
      control: "agent",
      request: { id: firstId, state: "ended", outcome: "expired" },
    });
    const expired = await client.until(isControlChanged);
    expect(expired.msg.params).toMatchObject({
      control: "agent",
      requestId: firstId,
      outcome: "expired",
      reattach: true,
      url: "https://app.example.com/after",
    });
    // asked about right after it timed out, an ended request is answered at once, however long the wait
    const late = await client.call(2, "Peacock.helpStatus", { requestId: firstId, waitMs: 60_000 });
    expect(resultOf(late.msg)).toMatchObject({ state: "ended", outcome: "expired" });
    expect(vi.getTimerCount()).toBe(0);

    const second = await client.call(3, "Peacock.requestHelp", { reason: "Sign in, please" });
    const secondId = resultOf(second.msg).requestId as string;
    expect(secondId).not.toBe(firstId);
    vi.advanceTimersByTime(59_999);
    gateway.takeControl("pane-h");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60 * 60_000);
    expect(gateway.grantInfo("pane-h")).toMatchObject({
      control: "human_control",
      request: { id: secondId, state: "human_control" },
    });
    const status = await client.call(4, "Peacock.helpStatus", { requestId: secondId });
    expect(resultOf(status.msg)).toMatchObject({ state: "human_control", control: "human_control" });
  });

  it("makes the page the person's when their input reaches it while the agent waits, so it never times out", async () => {
    useFakeClock();
    const { gateway } = setup({ timing: { responseMs: 30_000 }, now: () => Date.now() });
    expect(gateway.personInput("pane-h")).toBe(false);
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    // the agent drives: a person clicking on the page takes nothing
    expect(gateway.personInput("pane-h")).toBe(false);
    expect(gateway.grantInfo("pane-h")?.control).toBe("agent");

    const asked = await client.call(1, "Peacock.requestHelp", { reason: "Sign in" });
    const requestId = resultOf(asked.msg).requestId as string;
    client.send({ id: 2, method: "Peacock.helpStatus", params: { requestId, waitMs: 60_000 } });
    await handled(client, 3);
    vi.advanceTimersByTime(29_000);
    expect(gateway.personInput("pane-h")).toBe(true);
    expect(gateway.personInput("pane-h")).toBe(false);
    const held = await client.until((msg) => msg.id === 2);
    expect(resultOf(held.msg)).toMatchObject({ requestId, state: "human_control", control: "human_control" });
    expect(held.before.filter(isControlChanged).map((msg) => msg.params)).toEqual([
      expect.objectContaining({ control: "human_control", requestId, state: "human_control" }),
    ]);
    // a password half typed is never handed back by a timeout
    vi.advanceTimersByTime(60 * 60_000);
    expect(gateway.grantInfo("pane-h")).toMatchObject({
      control: "human_control",
      request: { id: requestId, state: "human_control" },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sets the timeout again when its timer fires before the clock says the request is due", async () => {
    useFakeClock();
    // the clock the request is dated by runs behind the timers, as Date.now can behind a busy loop's time
    let lag = 0;
    const { gateway } = setup({ timing: { responseMs: 30_000 }, now: () => Date.now() - lag });
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    const asked = await client.call(1, "Peacock.requestHelp", { reason: "Captcha" });
    const requestId = resultOf(asked.msg).requestId as string;
    client.send({ id: 2, method: "Peacock.helpStatus", params: { requestId, waitMs: 60_000 } });
    await handled(client, 3);
    lag = 5;
    vi.advanceTimersByTime(30_000);
    expect(gateway.grantInfo("pane-h")?.control).toBe("help_requested");
    vi.advanceTimersByTime(5);
    expect(gateway.grantInfo("pane-h")).toMatchObject({ control: "agent", request: { outcome: "expired" } });
    // the reply held for it hears the timeout then, not after its whole wait
    const held = await client.until((msg) => msg.id === 2);
    expect(resultOf(held.msg)).toMatchObject({ requestId, state: "ended", outcome: "expired" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells a held reply of the timeout when the person takes the page in the same turn", async () => {
    useFakeClock();
    const { gateway } = setup({ timing: { responseMs: 30_000 }, now: () => Date.now() });
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    const asked = await client.call(1, "Peacock.requestHelp", { reason: "Captcha" });
    const requestId = resultOf(asked.msg).requestId as string;
    client.send({ id: 2, method: "Peacock.helpStatus", params: { requestId, waitMs: 60_000 } });
    await handled(client, 3);
    vi.advanceTimersByTime(30_000);
    expect(gateway.takeControl("pane-h")).toBe(true);
    // both changes went out in that turn, in order; the held reply, let go by the first, follows them
    const held = await client.until((msg) => msg.id === 2);
    expect(resultOf(held.msg)).toMatchObject({ requestId, state: "ended", outcome: "expired" });
    const changes = held.before.filter(isControlChanged).map((msg) => msg.params);
    expect(changes).toEqual([
      expect.objectContaining({ control: "agent", requestId, outcome: "expired", reattach: true }),
      { control: "human_control" },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    const status = await client.call(4, "Peacock.helpStatus", { requestId });
    expect(resultOf(status.msg)).toMatchObject({ state: "ended", outcome: "expired", control: "human_control" });
    expect(gateway.grantInfo("pane-h")?.request).toMatchObject({ id: requestId, superseded: true });
  });

  it("answers a request right after a decline with the decline, until the cooldown passes", async () => {
    useFakeClock();
    const { gateway, helped } = setup({ timing: { cooldownMs: 60_000 }, now: () => Date.now() });
    const issued = await gateway.issueGrant("pane-h");
    const client = connect(issued.port, issued.secret);
    expect(gateway.declineHelp("pane-h")).toBe(false);
    const asked = await client.call(1, "Peacock.requestHelp", { reason: "Captcha" });
    const requestId = resultOf(asked.msg).requestId as string;

    expect(gateway.declineHelp("pane-h")).toBe(true);
    const declined = await client.until(isControlChanged);
    expect(declined.msg.params).toMatchObject({ control: "agent", requestId, outcome: "declined" });
    const again = await client.call(2, "Peacock.requestHelp", { reason: "Please" });
    expect(resultOf(again.msg)).toMatchObject({ requestId, state: "ended", outcome: "declined", retryAfterMs: 60_000 });
    expect(gateway.grantInfo("pane-h")?.control).toBe("agent");

    vi.advanceTimersByTime(59_999);
    const almost = await client.call(3, "Peacock.requestHelp", { reason: "Please" });
    expect(resultOf(almost.msg)).toMatchObject({ requestId, outcome: "declined", retryAfterMs: 1 });
    vi.advanceTimersByTime(1);
    const later = await client.call(4, "Peacock.requestHelp", { reason: "Please" });
    expect(resultOf(later.msg)).toMatchObject({ state: "pending" });
    expect(resultOf(later.msg).requestId).not.toBe(requestId);
    expect(helped).toHaveLength(2);
  });

  it("goes on when whoever follows the gateway throws", async () => {
    const fake = createFakePaneContents();
    const logged: string[] = [];
    let broken = false;
    const gateway = new PaneCdpGateway(
      (id) => (id === "pane-h" ? fake.pane : undefined),
      () => {
        if (broken) throw new Error("window gone");
      },
      {
        onHelpRequested: () => {
          throw new Error("no notifications");
        },
        log: (message) => logged.push(message),
      },
    );
    gateways.push(gateway);
    const issued = await gateway.issueGrant("pane-h");
    const { client, sessionId } = await attached(issued.port, issued.secret);
    broken = true;
    const asked = await client.call(3, "Peacock.requestHelp", { reason: "Captcha" });
    expect(resultOf(asked.msg)).toMatchObject({ state: "pending" });
    expect(asked.before.map((msg) => msg.method)).toEqual(["Target.detachedFromTarget", "Peacock.controlChanged"]);
    const refused = await client.call(4, "Runtime.evaluate", { expression: "1" }, sessionId);
    expect(refused.msg.error).toMatchObject({ code: HUMAN_CONTROL_CODE });
    expect(gateway.takeControl("pane-h")).toBe(true);
    expect(logged.some((line) => line.includes("onChange"))).toBe(true);
    expect(logged.some((line) => line.includes("onHelpRequested"))).toBe(true);
    broken = false;
  });
});

describe("terminalAgentSession remote metadata", () => {
  it("propagates machineId, machineName, and terminalAddress from TerminalSessionRecord", () => {
    const row = terminalAgentSession({
      id: "terminal-1",
      title: "build-box · bash",
      workspace: "~",
      createdAt: "2026-12-10T00:00:00.000Z",
      agentKind: "shell",
      machineId: "m-build",
      machineName: "build-box",
      terminalAddress: "t1",
    });
    expect(row.machineId).toBe("m-build");
    expect(row.machineName).toBe("build-box");
    expect(row.terminalAddress).toBe("t1");
  });
});
