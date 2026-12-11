import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import type { GlobalSearchResult } from "../../shared/productivity-ipc.js";
import { REMOTE_API } from "../../shared/remote-protocol.js";
import { DeviceStore } from "./devices.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemoteServer } from "./server.js";

/**
 * Files and search from a phone (design M6) through the real server: what a view-only device may
 * read, the sessions whose folders are never read, the query strings refused, and a search whose
 * hidden rows are gone before the limit.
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

const found = (sessionId: string, index: number): GlobalSearchResult => ({
  sessionId,
  itemId: `${sessionId}-${index}`,
  sessionTitle: sessionId,
  workspace: "/w",
  kind: "message",
  displayText: "배포",
  snippet: "배포",
});

async function harness() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-m6s-")));
  directories.push(directory);
  const project = path.join(directory, "proj");
  mkdirSync(path.join(project, "src"), { recursive: true });
  writeFileSync(path.join(project, "src", "app.ts"), "export {};\n");
  writeFileSync(path.join(project, ".env"), "TOKEN=1");
  writeFileSync(path.join(directory, "outside.txt"), "outside");
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const sessions = [
    row("s-1", project),
    row("shell-1", project, { runtime: "herdr", agentKind: "shell" }),
    row("far-1", project, { machineId: "m-1" }),
  ];
  const listWorkspaceFiles = vi.fn(async () => ({ files: ["src/app.ts", ".env"], truncated: false, source: "git" as const }));
  const host = {
    getConnection: async () => ({ state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: project }),
    listSessions: async () => sessions,
    hiddenFromRemote: (sessionId: string) => sessionId === "shell-1",
    listWorkspaceFiles,
  } as unknown as RemoteOperationsHost;
  const searchTranscripts = vi.fn(async () => [
    ...Array.from({ length: 10 }, (_, index) => found("shell-1", index)),
    ...Array.from({ length: 10 }, (_, index) => found("s-1", index)),
  ]);
  const searchSessions = vi.fn(async () => []);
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
    search: () => ({ searchTranscripts, searchSessions }),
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
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as any, text };
  };
  return { directory, project, pair, get, origin, listWorkspaceFiles, searchTranscripts };
}

describe("files from a phone", () => {
  it("lets a view-only device list names but never read what is in a file", async () => {
    const base = await harness();
    const token = await base.pair("view");
    const listing = await base.get(token, REMOTE_API.sessionFiles("s-1"));
    expect(listing.status).toBe(200);
    expect(listing.body.result.entries.map((entry: { path: string }) => entry.path)).toEqual(["src"]);
    expect((await base.get(token, `${REMOTE_API.sessionFile("s-1")}?path=src%2Fapp.ts`)).status).toBe(403);
    expect((await base.get(token, REMOTE_API.workspaceFiles("s-1"))).status).toBe(200);
  });

  it("reads a file by relative path for a control device, with no absolute path in the answer", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const file = await base.get(token, `${REMOTE_API.sessionFile("s-1")}?path=src%2Fapp.ts`);
    expect(file.status).toBe(200);
    expect(file.body.result).toMatchObject({ path: "src/app.ts", kind: "text", text: "export {};\n" });
    const folder = await base.get(token, `${REMOTE_API.sessionFiles("s-1")}?path=src`);
    expect(folder.body.result).toEqual({ directory: "src", entries: [{ name: "app.ts", path: "src/app.ts", kind: "file" }] });
    for (const answer of [file, folder]) expect(answer.text).not.toContain(base.directory);
  });

  it("refuses paths that climb out or name a secret, and reads no other machine's or hidden session's folder", async () => {
    const base = await harness();
    const token = await base.pair("control");
    const refused = [
      `${REMOTE_API.sessionFile("s-1")}?path=..%2Foutside.txt`,
      `${REMOTE_API.sessionFile("s-1")}?path=${encodeURIComponent(path.join(base.directory, "outside.txt"))}`,
      `${REMOTE_API.sessionFile("s-1")}?path=.env`,
      `${REMOTE_API.sessionFile("far-1")}?path=src%2Fapp.ts`,
      `${REMOTE_API.sessionFile("shell-1")}?path=src%2Fapp.ts`,
      REMOTE_API.sessionFiles("far-1"),
      REMOTE_API.sessionFiles("shell-1"),
      REMOTE_API.workspaceFiles("shell-1"),
      REMOTE_API.workspaceFiles("far-1"),
    ];
    for (const endpoint of refused) {
      const answer = await base.get(token, endpoint);
      expect(answer.status, endpoint).not.toBe(200);
      expect(answer.text).not.toContain("outside");
      expect(answer.text).not.toContain("TOKEN");
    }
  });

  it("keeps secret names out of an @ list", async () => {
    const base = await harness();
    const token = await base.pair("view");
    const answer = await base.get(token, REMOTE_API.workspaceFiles("s-1"));
    expect(answer.body.result.files).toEqual(["src/app.ts"]);
  });

  it("refuses a query string a read does not take, and a write method", async () => {
    const base = await harness();
    const token = await base.pair("control");
    expect((await base.get(token, `${REMOTE_API.sessionFiles("s-1")}?root=%2F`)).status).toBe(400);
    expect((await base.get(token, `${REMOTE_API.sessionFile("s-1")}?path=a&path=b`)).status).toBe(400);
    expect((await base.get(token, `${REMOTE_API.workspaceFiles("s-1")}?path=src`)).status).toBe(400);
    const posted = await fetch(`${base.origin}${REMOTE_API.sessionFile("s-1")}?path=src%2Fapp.ts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: base.origin },
      body: JSON.stringify({ operationId: "op-file0001" }),
    });
    expect(posted.status).toBe(405);
  });
});

describe("search from a phone", () => {
  it("drops hidden sessions' rows before cutting to the limit", async () => {
    const base = await harness();
    const token = await base.pair("view");
    const answer = await base.get(token, `${REMOTE_API.search}?q=%EB%B0%B0%ED%8F%AC&scope=transcripts&limit=3`);
    expect(answer.status).toBe(200);
    expect(answer.body.result.map((result: GlobalSearchResult) => result.itemId)).toEqual(["s-1-0", "s-1-1", "s-1-2"]);
    expect(base.searchTranscripts).toHaveBeenCalledWith("배포", 100);
  });

  it("refuses a search without words, with an overlong query or an unknown scope", async () => {
    const base = await harness();
    const token = await base.pair("view");
    for (const query of ["scope=transcripts", `q=${"a".repeat(201)}&scope=transcripts`, "q=a&scope=everything", "q=a&scope=sessions&limit=-1"])
      expect((await base.get(token, `${REMOTE_API.search}?${query}`)).status, query).toBe(400);
    expect(base.searchTranscripts).not.toHaveBeenCalled();
  });
});
