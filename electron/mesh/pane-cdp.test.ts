import { createConnection, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CdpError, routeOf } from "./pane-cdp-policy.js";
import { PaneCdpGateway, keyOf, type PaneContents } from "./pane-cdp.js";
import type { DebuggerListener } from "./pane-cdp-session.js";
import { terminalAgentSession } from "../terminal-session-row.js";

function createFakePaneContents(initialUrl = "https://example.com", initialTitle = "Example") {
  let attached = false;
  let url = initialUrl;
  let title = initialTitle;
  const listeners = new Set<DebuggerListener>();
  const detachListeners = new Set<() => void>();
  const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === "Target.getTargetInfo") {
      return { targetInfo: { targetId: "REAL_TARGET_1" } };
    }
    if (method === "Target.attachToTarget") {
      return { sessionId: "REAL_SESSION_1" };
    }
    if (method === "Target.detachFromTarget") {
      return {};
    }
    if (method === "Runtime.evaluate" && sessionId === "REAL_SESSION_1") {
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

  close(): void {
    this.socket.destroy();
  }
}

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
