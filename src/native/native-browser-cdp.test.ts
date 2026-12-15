import { describe, expect, it, vi } from "vitest";
import { CdpError } from "../../electron/mesh/pane-cdp-policy";
import type { DebuggerListener, PaneDebugger } from "../../electron/mesh/pane-cdp-session";
import { NativePaneCdpGateway, cdpKeyOf, type NativeCdpBackend } from "./native-browser-cdp";

class FakeDebugger implements PaneDebugger {
  readonly listeners = new Set<DebuggerListener>();
  readonly sendCommand = vi.fn(async (method: string, _params?: object) => {
    if (method === "Target.getTargetInfo") {
      return {
        targetInfo: {
          targetId: "real-target",
          type: "page",
          title: "Example",
          url: "https://example.com/",
        },
      };
    }
    if (method === "Target.attachToTarget") return { sessionId: "real-session" };
    if (method === "Target.detachFromTarget") return {};
    if (method === "Runtime.evaluate") return { result: { type: "string", value: "ok" } };
    throw new CdpError(-32601, `no debugger for ${method}`);
  });

  on(_event: "message", listener: DebuggerListener): void {
    this.listeners.add(listener);
  }

  off(_event: "message", listener: DebuggerListener): void {
    this.listeners.delete(listener);
  }
}

function fixture() {
  const writes: Array<{ connectionId: number; message: Record<string, unknown> }> = [];
  let wake: Array<() => void> = [];
  const fakeDebugger = new FakeDebugger();
  const revoked: string[] = [];
  const backend: NativeCdpBackend = {
    grant: vi.fn(async () => 9333),
    revoke: vi.fn(async (id: string) => {
      revoked.push(id);
    }),
    write: vi.fn(async (connectionId: number, message: Record<string, unknown>) => {
      writes.push({ connectionId, message });
      for (const resolve of wake.splice(0)) resolve();
    }),
  };
  let now = 1_000;
  const help: string[] = [];
  const gateway = new NativePaneCdpGateway({
    backend,
    pane: (id) =>
      id === "pane-1"
        ? { debugger: fakeDebugger, getURL: () => "https://example.com/", getTitle: () => "Example" }
        : undefined,
    now: () => now,
    newSecret: () => "secret-value",
    newRequestId: () => "request-1",
    onHelpRequested: (id) => help.push(id),
  });
  const waitFor = async <T>(pick: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => wake.push(resolve));
    }
  };
  const response = (id: number) =>
    waitFor(() => writes.find((write) => write.message.id === id)?.message);
  return { gateway, backend, debugger: fakeDebugger, writes, help, revoked, response, waitFor, advance: (ms: number) => { now += ms; } };
}

async function attach(
  gateway: NativePaneCdpGateway,
  response: (id: number) => Promise<Record<string, unknown>>,
  base = 1,
  open = false,
) {
  if (open) gateway.openConnection("pane-1", 7);
  gateway.receiveMessage("pane-1", 7, { id: base, method: "Target.getTargets", params: {} });
  const targets = await response(base);
  const targetId = (targets.result as { targetInfos: Array<{ targetId: string }> }).targetInfos[0]!.targetId;
  gateway.receiveMessage("pane-1", 7, {
    id: base + 1,
    method: "Target.attachToTarget",
    params: { targetId, flatten: true },
  });
  const attached = await response(base + 1);
  return (attached.result as { sessionId: string }).sessionId;
}

describe("native browser CDP gateway", () => {
  it("issues grants and forwards scoped CDP sessions with control handoff", async () => {
    const { gateway, debugger: fakeDebugger, response, waitFor, writes } = fixture();
    const issued = await gateway.issueGrant("pane-1", "Coding agent");
    expect(issued).toMatchObject({
      active: true,
      driver: "Coding agent",
      port: 9333,
      secret: "secret-value",
      keyHash: await cdpKeyOf("secret-value"),
      control: "agent",
      connectedClients: 0,
    });
    expect(gateway.agentControls()).toEqual([
      { id: "pane-1", agentControl: expect.objectContaining({ port: 9333, control: "agent" }) },
    ]);
    const sessionId = await attach(gateway, response, 1, true);
    expect(sessionId).toBeTruthy();
    gateway.receiveMessage("pane-1", 7, {
      id: 3,
      method: "Runtime.evaluate",
      sessionId,
      params: { expression: "1 + 1", returnByValue: true },
    });
    const evaluated = await response(3);
    expect(evaluated).toMatchObject({ id: 3, sessionId, result: { result: { value: "ok" } } });
    expect(fakeDebugger.sendCommand).toHaveBeenCalledWith(
      "Runtime.evaluate",
      { expression: "1 + 1", returnByValue: true },
      "real-session",
    );
    expect(gateway.takeControl("pane-1")).toBe(true);
    const changed = await waitFor(() =>
      writes.find((write) => write.message.method === "Peacock.controlChanged")?.message,
    );
    expect(changed.params).toMatchObject({ control: "human_control" });
    gateway.receiveMessage("pane-1", 7, {
      id: 4,
      method: "Runtime.evaluate",
      sessionId,
      params: { expression: "2" },
    });
    const refused = await response(4);
    expect(refused.error).toMatchObject({ code: -32010 });
    expect(gateway.handBack("pane-1")).toBe(true);
    const nextSession = await attach(gateway, response, 5);
    gateway.receiveMessage("pane-1", 7, {
      id: 7,
      method: "Runtime.evaluate",
      sessionId: nextSession,
      params: { expression: "3" },
    });
    const allowed = await response(7);
    expect(allowed.error).toBeUndefined();
  });

  it("handles help requests and revokes grants cleanly", async () => {
    const { gateway, backend, revoked, response, help, waitFor, advance } = fixture();
    await gateway.issueGrant("pane-1");
    const sessionId = await attach(gateway, response, 1, true);
    gateway.receiveMessage("pane-1", 7, {
      id: 10,
      method: "Peacock.requestHelp",
      sessionId,
      params: { reason: "Sign in", kind: "sign-in", waitMs: 0 },
    });
    const asked = await response(10);
    expect(asked.result).toMatchObject({
      requestId: "request-1",
      state: "pending",
      control: "help_requested",
    });
    expect(help).toEqual(["pane-1"]);
    expect(gateway.agentControls()[0]?.agentControl.request).toMatchObject({
      id: "request-1",
      state: "pending",
      kind: "sign-in",
    });
    advance(1);
    expect(gateway.declineHelp("pane-1")).toBe(true);
    const status = await waitFor(() => {
      const entry = gateway.agentControls()[0]?.agentControl;
      return entry && entry.request?.state === "ended" ? entry : undefined;
    });
    expect(status.request?.outcome).toBe("declined");
    expect(status.control).toBe("agent");
    gateway.receiveMessage("pane-1", 7, {
      id: 11,
      method: "Target.detachFromTarget",
      params: { sessionId },
    });
    await response(11);
    await gateway.revoke("pane-1");
    expect(revoked).toEqual(["pane-1"]);
    expect(backend.revoke).toHaveBeenCalledWith("pane-1");
    expect(gateway.agentControls()).toEqual([]);
    expect(gateway.grantInfo("pane-1")).toBeUndefined();
  });
});
