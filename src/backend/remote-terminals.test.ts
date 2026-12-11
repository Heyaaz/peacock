import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";
import { REMOTE_API } from "../../shared/remote-protocol";
import { RemoteAgentBackend } from "./remote-agent-backend";

/** Another computer's terminal rows join the phone's session list from their own route (mobile M3). */

const TOKEN = "t".repeat(43);

function row(id: string, title = id): AgentSession {
  return {
    id,
    title,
    subtitle: "",
    workspace: "~",
    runtime: "terminal" as AgentSession["runtime"],
    status: "idle",
    updatedAt: "",
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
    agentKind: "shell",
    machineId: "machine-air",
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function liveStream() {
  const encoder = new TextEncoder();
  let push!: (chunk: string) => void;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(encoder.encode(chunk));
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
  return { response, push: (chunk: string) => push(chunk) };
}

function backend(terminals: () => Response) {
  const stream = liveStream();
  const gjc = { ...row("s-1"), runtime: "gjc" as const, agentKind: undefined, machineId: undefined };
  const instance = new RemoteAgentBackend({
    baseUrl: "https://mac.example.ts.net",
    storage: { read: () => TOKEN, write: () => undefined, clear: () => undefined },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(REMOTE_API.state))
        return json(200, {
          connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/" },
          sessions: [gjc],
          device: { id: "d", name: "iPhone", permission: "control" },
          server: { version: "1", time: "", workspace: "", protocol: 1 },
        });
      if (url.endsWith(REMOTE_API.terminals)) return terminals();
      if (url.includes(REMOTE_API.events)) return stream.response;
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch,
  });
  return { instance, stream };
}

async function settle(test: () => boolean): Promise<void> {
  for (let waited = 0; waited < 1000 && !test(); waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("remote backend terminal rows", () => {
  it("adds the terminal rows to the snapshot's sessions", async () => {
    const { instance } = backend(() => json(200, { sessions: [row("terminal-a")] }));
    const sessions = await instance.listSessions();
    instance.dispose();
    expect(sessions.map((session) => session.id)).toEqual(["s-1", "terminal-a"]);
  });

  it("keeps the rows it had when the terminal list cannot be read, and drops them when access is gone", async () => {
    let answer: () => Response = () => json(200, { sessions: [row("terminal-a")] });
    const { instance } = backend(() => answer());
    await instance.listSessions();
    answer = () => {
      throw new TypeError("offline");
    };
    expect((await instance.listSessions()).map((session) => session.id)).toEqual(["s-1", "terminal-a"]);
    answer = () => json(403, { error: { code: "forbidden", message: "no" } });
    expect((await instance.listSessions()).map((session) => session.id)).toEqual(["s-1"]);
    instance.dispose();
  });

  it("turns the host's ping into the rows that came, changed and went", async () => {
    let rows = [row("terminal-a"), row("terminal-b")];
    const { instance, stream } = backend(() => json(200, { sessions: rows }));
    await instance.listSessions();
    const events: AgentEvent[] = [];
    instance.subscribe((event) => events.push(event));
    rows = [row("terminal-a", "renamed"), row("terminal-c")];
    stream.push('event: terminals\ndata: {"changed":true}\n\n');
    await settle(() => events.length >= 3);
    instance.dispose();
    expect(events).toEqual(
      expect.arrayContaining([
        { type: "session.updated", session: row("terminal-a", "renamed") },
        { type: "session.created", session: row("terminal-c") },
        { type: "session.deleted", sessionId: "terminal-b" },
      ]),
    );
    expect(events).toHaveLength(3);
  });

  it("reads another computer's screen through its own bridge", async () => {
    const { instance } = backend(() => json(200, { sessions: [] }));
    expect(typeof instance.remoteTerminals.readScreen).toBe("function");
    instance.dispose();
  });
});
