import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import { REMOTE_API } from "../../shared/remote-protocol.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemoteAccessService } from "./service.js";
import { TailscaleClient } from "./tailscale.js";

/**
 * A session's model and effort as the service keeps them (design M5): GJC publishes a session's
 * configuration once, when it opens, so access switched on, or moved to another port, after that
 * must still let a phone read and change them.
 */

const directories: string[] = [];
const services: RemoteAccessService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

let portCursor = 41_000 + Math.floor(Math.random() * 4_000);
function nextTestPort(): number {
  portCursor += 1;
  return portCursor;
}

const SESSION: AgentSession = {
  id: "s-1",
  title: "s-1",
  subtitle: "",
  workspace: "/tmp/ws",
  runtime: "gjc",
  status: "idle",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#fff",
  ownership: "gajae",
  attachment: "attached",
};

const CONFIG = {
  type: "session.config" as const,
  sessionId: "s-1",
  options: [
    {
      id: "model",
      name: "모델",
      category: "model",
      type: "select" as const,
      currentValue: "a",
      options: [
        { value: "a", name: "A" },
        { value: "b", name: "B" },
      ],
    },
  ],
};

async function service() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-config-")));
  directories.push(directory);
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const setSessionConfig = vi.fn(async () => undefined);
  const host = {
    getConnection: async () => ({ state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp/ws" }),
    listSessions: async () => [SESSION],
    setSessionConfig,
  } as unknown as RemoteOperationsHost;
  const instance = new RemoteAccessService({
    userDataDirectory: directory,
    webRoot,
    version: "0.1.0",
    workspace: () => "/tmp/ws",
    host,
    tailscale: new TailscaleClient({ runner: async () => ({ stdout: "", stderr: "not found", code: 1 }) }),
  });
  services.push(instance);
  await instance.setPort(nextTestPort());
  const pair = async () => {
    const withCode = await instance.issuePairingCode("control");
    const origin = `http://127.0.0.1:${withCode.port}`;
    const paired = await fetch(`${origin}${REMOTE_API.pair}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ code: withCode.pairing!.code, deviceName: "iPhone" }),
    });
    return { origin, token: ((await paired.json()) as { token: string }).token };
  };
  const change = async (origin: string, token: string, operationId: string) => {
    const response = await fetch(`${origin}${REMOTE_API.sessionConfig("s-1")}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ operationId, configId: "model", value: "b" }),
    });
    return (await response.json()) as { state: string; message?: string };
  };
  const options = async (origin: string, token: string) => {
    const response = await fetch(`${origin}${REMOTE_API.sessionConfigOptions("s-1")}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return ((await response.json()) as { result: unknown[] }).result;
  };
  return { instance, setSessionConfig, pair, change, options };
}

describe("a session's configuration published before the listener", () => {
  it("lets a phone change the model once access is switched on after the session opened", async () => {
    const base = await service();
    base.instance.publish(CONFIG);
    await base.instance.setEnabled(true);
    const { origin, token } = await base.pair();
    expect(await base.options(origin, token)).toEqual(CONFIG.options);
    expect(await base.change(origin, token, "op-config001")).toMatchObject({ state: "completed" });
    expect(base.setSessionConfig).toHaveBeenCalledExactlyOnceWith("s-1", "model", "b");
  });

  it("keeps it when the listener moves to another port", async () => {
    const base = await service();
    await base.instance.setEnabled(true);
    base.instance.publish(CONFIG);
    await base.instance.setPort(nextTestPort());
    const { origin, token } = await base.pair();
    expect(await base.change(origin, token, "op-config002")).toMatchObject({ state: "completed" });
  });

  it("forgets a deleted session's, whether or not a listener runs", async () => {
    const base = await service();
    base.instance.publish(CONFIG);
    base.instance.publish({ type: "session.deleted", sessionId: "s-1" });
    await base.instance.setEnabled(true);
    const { origin, token } = await base.pair();
    expect(await base.change(origin, token, "op-config003")).toMatchObject({ state: "failed" });
    expect(base.setSessionConfig).not.toHaveBeenCalled();
  });
});
