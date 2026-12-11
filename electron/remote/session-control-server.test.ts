import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, CreateSessionInput } from "../../shared/agent-contract.js";
import { REMOTE_API } from "../../shared/remote-protocol.js";
import { DeviceStore } from "./devices.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemoteServer } from "./server.js";

/**
 * Session management from a phone (design M5) through the real server: the permission each
 * operation needs, the operation ID that keeps a retried creation to one session, the rate a
 * device may create at, and the checks no request body can skip.
 */

const directories: string[] = [];
const servers: RemoteServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function row(id: string, workspace: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    title: id,
    subtitle: "",
    workspace,
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

async function harness() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-m5-")));
  directories.push(directory);
  const project = path.join(directory, "proj");
  mkdirSync(path.join(project, "src"), { recursive: true });
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const sessions = [row("s-1", project), row("shell-1", project, { runtime: "herdr", agentKind: "shell" })];
  let created = 0;
  // Slow enough that a retry sent while it runs finds it in flight.
  const createSession = vi.fn(async (input: CreateSessionInput) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    created += 1;
    return row(`new-${created}`, input.workspace, { title: input.title ?? "New session" });
  });
  const renameSession = vi.fn(async () => undefined);
  const setSessionConfig = vi.fn(async () => undefined);
  const host = {
    getConnection: async () => ({ state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: project }),
    listSessions: async () => sessions,
    hiddenFromRemote: (sessionId: string) => sessionId === "shell-1",
    createSession,
    renameSession,
    setSessionConfig,
  } as unknown as RemoteOperationsHost;
  const devices = new DeviceStore(path.join(directory, "remote-devices.json"));
  let port = 0;
  const server = new RemoteServer({
    webRoot,
    version: "0.1.0",
    workspace: project,
    devices,
    host,
    port: 0,
    allowedHosts: () => ["127.0.0.1"],
    allowedOrigins: () => [`http://127.0.0.1:${port}`],
  });
  await server.start();
  port = server.address.port;
  servers.push(server);
  const origin = `http://127.0.0.1:${port}`;
  const pair = async (permission: "view" | "control") => {
    const pairing = devices.issuePairingCode(permission);
    const response = await fetch(`${origin}${REMOTE_API.pair}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ code: pairing.code, deviceName: "iPhone" }),
    });
    return ((await response.json()) as { token: string }).token;
  };
  const get = async (token: string, endpoint: string) => {
    const response = await fetch(`${origin}${endpoint}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: (await response.json()) as any };
  };
  const post = async (token: string, endpoint: string, body: unknown, headers: Record<string, string> = { Origin: origin }) => {
    const response = await fetch(`${origin}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  return { server, project, createSession, renameSession, setSessionConfig, pair, get, post, origin };
}

const modelOptions = {
  type: "session.config" as const,
  sessionId: "s-1",
  options: [
    { id: "model", name: "모델", category: "model", type: "select" as const, currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] },
    { id: "thinking", name: "생각", category: "thought_level", type: "select" as const, currentValue: "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
    { id: "mode", name: "모드", category: "mode", type: "select" as const, currentValue: "ask", options: [{ value: "ask", name: "ask" }, { value: "yolo", name: "yolo" }] },
  ],
};

describe("session management from a phone", () => {
  it("lets a view-only device read settings but start, rename and change nothing", async () => {
    const base = await harness();
    const token = await base.pair("view");
    expect((await base.post(token, REMOTE_API.sessions, { operationId: "op-view0001", input: { workspace: base.project } })).status).toBe(403);
    expect((await base.get(token, REMOTE_API.sessionRoots)).status).toBe(403);
    expect((await base.post(token, REMOTE_API.rename("s-1"), { operationId: "op-view0002", title: "x" })).status).toBe(403);
    expect((await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-view0003", configId: "model", value: "b" })).status).toBe(403);
    expect((await base.get(token, REMOTE_API.sessionConfigOptions("s-1"))).status).toBe(200);
    expect(base.createSession).not.toHaveBeenCalled();
    expect(base.renameSession).not.toHaveBeenCalled();
    expect(base.setSessionConfig).not.toHaveBeenCalled();
  });

  it("lists the host's project roots, and starts a session in one with the request rebuilt", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const roots = await base.get(token, REMOTE_API.sessionRoots);
    expect(roots.body.result).toEqual([{ root: base.project, name: "proj" }]);
    const response = await base.post(token, REMOTE_API.sessions, {
      operationId: "op-create01",
      input: { title: "폰에서", workspace: base.project, runtime: "gjc", isolation: "worktree", launch: { model: "x" } },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ state: "completed", result: { id: "new-1", workspace: base.project } });
    expect(base.createSession).toHaveBeenCalledExactlyOnceWith({
      runtime: "gjc",
      workspace: base.project,
      isolation: "workspace",
      title: "폰에서",
    });
  });

  it("starts one session for one operation ID, however often and however fast it is sent", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const body = { operationId: "op-dupe0001", input: { workspace: base.project } };
    const [first, second] = await Promise.all([
      base.post(token, REMOTE_API.sessions, body),
      base.post(token, REMOTE_API.sessions, body),
    ]);
    const third = await base.post(token, REMOTE_API.sessions, body);
    expect([first.body.result.id, second.body.result.id, third.body.result.id]).toEqual(["new-1", "new-1", "new-1"]);
    expect(base.createSession).toHaveBeenCalledTimes(1);
  });

  it("refuses a device's sixth new session within a minute, but still answers a repeat of an earlier one", async () => {
    const base = await harness();
    const token = await base.pair("control");
    for (let index = 0; index < 5; index += 1) {
      const response = await base.post(token, REMOTE_API.sessions, { operationId: `op-rate000${index}`, input: { workspace: base.project } });
      expect(response.body.state).toBe("completed");
    }
    const sixth = await base.post(token, REMOTE_API.sessions, { operationId: "op-rate0005", input: { workspace: base.project } });
    expect(sixth.body).toMatchObject({ state: "failed", message: "Too many new sessions; wait a minute" });
    const repeat = await base.post(token, REMOTE_API.sessions, { operationId: "op-rate0000", input: { workspace: base.project } });
    expect(repeat.body).toMatchObject({ state: "completed", result: { id: "new-1" } });
    expect(base.createSession).toHaveBeenCalledTimes(5);
  });

  it("counts only the new sessions the host would start against a device's rate", async () => {
    const base = await harness();
    const token = await base.pair("control");
    // refused for the folder before any booking: five of them leave the device's minute untouched
    for (let index = 0; index < 5; index += 1) {
      const refused = await base.post(token, REMOTE_API.sessions, { operationId: `op-wrong00${index}`, input: { workspace: "/" } });
      expect(refused.body.state).toBe("failed");
      expect(refused.body.message).not.toContain("wait a minute");
    }
    for (let index = 0; index < 5; index += 1) {
      const started = await base.post(token, REMOTE_API.sessions, { operationId: `op-right00${index}`, input: { workspace: base.project } });
      expect(started.body.state).toBe("completed");
    }
    expect(base.createSession).toHaveBeenCalledTimes(5);
  });

  it("starts no shell and nothing outside the roots, whatever the body says", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const refused = [
      { runtime: "herdr", workspace: base.project },
      { runtime: "herdr", agentKind: "shell", workspace: base.project },
      { runtime: "gjc", workspace: path.join(base.project, "src") },
      { runtime: "gjc", workspace: "/" },
    ];
    for (const [index, input] of refused.entries()) {
      const response = await base.post(token, REMOTE_API.sessions, { operationId: `op-refuse0${index}`, input });
      expect(response.body.state).toBe("failed");
    }
    expect(base.createSession).not.toHaveBeenCalled();
  });

  it("needs an operation ID and the app's own origin to start a session", async () => {
    const base = await harness();
    const token = await base.pair("control");
    expect((await base.post(token, REMOTE_API.sessions, { input: { workspace: base.project } })).status).toBe(400);
    expect(
      (await base.post(token, REMOTE_API.sessions, { operationId: "op-origin01", input: { workspace: base.project } }, { Origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await base.get(token, REMOTE_API.sessions)).status).toBe(405);
    expect(base.createSession).not.toHaveBeenCalled();
  });

  it("renames with a cleaned title, and not a shell", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const renamed = await base.post(token, REMOTE_API.rename("s-1"), { operationId: "op-rename01", title: "  둘째\n줄\u202e " });
    expect(renamed.body.state).toBe("completed");
    expect(base.renameSession).toHaveBeenCalledExactlyOnceWith("s-1", "둘째 줄");
    const shell = await base.post(token, REMOTE_API.rename("shell-1"), { operationId: "op-rename02", title: "x" });
    expect(shell.body.state).toBe("failed");
    expect(base.renameSession).toHaveBeenCalledTimes(1);
  });

  it("offers and changes only the model and effort the host published for the session", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const before = await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-config01", configId: "model", value: "b" });
    expect(before.body).toMatchObject({ state: "failed", message: expect.stringMatching(/not offered/u) });
    base.server.publish(modelOptions);
    const offered = await base.get(token, REMOTE_API.sessionConfigOptions("s-1"));
    expect(offered.body.result.map((option: { id: string }) => option.id)).toEqual(["model", "thinking"]);
    expect((await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-config02", configId: "model", value: "b" })).body.state).toBe("completed");
    expect((await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-config03", configId: "thinking", value: "high" })).body.state).toBe("completed");
    expect((await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-config04", configId: "mode", value: "yolo" })).body.state).toBe("failed");
    expect((await base.post(token, REMOTE_API.sessionConfig("s-1"), { operationId: "op-config05", configId: "model", value: "z" })).body.state).toBe("failed");
    expect(base.setSessionConfig.mock.calls).toEqual([
      ["s-1", "model", "b"],
      ["s-1", "thinking", "high"],
    ]);
  });

  it("keeps no configuration of a session the host keeps off remote devices", async () => {
    const base = await harness();
    const token = await base.pair("control");
    base.server.publish({ ...modelOptions, sessionId: "shell-1" });
    expect((await base.get(token, REMOTE_API.sessionConfigOptions("shell-1"))).status).toBe(502);
    const change = await base.post(token, REMOTE_API.sessionConfig("shell-1"), { operationId: "op-config06", configId: "model", value: "b" });
    expect(change.body.state).toBe("failed");
    expect(base.setSessionConfig).not.toHaveBeenCalled();
  });
});
