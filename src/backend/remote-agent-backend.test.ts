import { describe, expect, it, vi } from "vitest";
import { REMOTE_API, type RemotePermission } from "../../shared/remote-protocol";
import { isAdvisoryMessage } from "../app/app-notices";
import { humanErrorMessage } from "../app/format";
import { BACKEND_ACTIONS } from "./backend-actions";
import { REMOTE_UNSUPPORTED_ACTIONS, RemoteAgentBackend } from "./remote-agent-backend";
import { TOKEN_STORAGE_KEY } from "../remote/client";

const TOKEN = "t".repeat(43);

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function liveEventStream() {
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

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

function snapshotCount(calls: readonly Call[]): number {
  return calls.filter((call) => call.url.endsWith(REMOTE_API.state)).length;
}

function storage() {
  return {
    read: () => TOKEN,
    write: () => undefined,
    clear: () => undefined,
  };
}

function backend(
  respond: (call: Call) => Response | undefined,
  options: { permission?: RemotePermission; sessionIds?: string[] } = {},
) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
    };
    calls.push(call);
    if (url === "/api/state" || url.endsWith(REMOTE_API.state)) {
      const custom = respond(call);
      if (custom) return custom;
      return new Response(
        JSON.stringify({
          connection: {
            state: "connected",
            backend: "gjc",
            label: "GJC",
            detail: "원격",
            workspace: "/tmp/ws",
          },
          sessions: (options.sessionIds ?? ["s-1"]).map((id) => ({
            id,
            title: "세션",
            subtitle: "",
            workspace: "/tmp/ws",
            runtime: "gjc",
            status: "idle",
            updatedAt: new Date(0).toISOString(),
            pinned: false,
            unread: false,
            accent: "#fff",
            ownership: "gajae",
            attachment: "attached",
          })),
          device: { id: "d-1", name: "iPhone", permission: options.permission ?? "control" },
          server: { version: "0.1.0", time: new Date(0).toISOString(), workspace: "/tmp/ws", protocol: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes(REMOTE_API.events)) {
      const custom = respond(call);
      if (custom) return custom;
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    const response = respond(call);
    if (!response && call.url === REMOTE_API.delegations)
      return new Response(JSON.stringify({ error: { code: "not-found", message: "Unknown endpoint" } }), { status: 404 });
    if (!response) throw new Error(`unexpected request: ${call.method} ${call.url}`);
    return response;
  }) as typeof fetch;
  const instance = new RemoteAgentBackend({
    baseUrl: "",
    storage: storage(),
    fetchImpl,
    reconnect: { minDelayMs: 2, maxDelayMs: 4, jitter: () => 0 },
  });
  return { instance, calls };
}

function completed(body: unknown): Response {
  return new Response(
    JSON.stringify({
      operationId: "op-test000001",
      state: "completed",
      result: body,
      at: new Date(0).toISOString(),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("remote agent backend", () => {
  it("reads the authoritative snapshot for connection and sessions", async () => {
    const { instance } = backend(() => undefined);
    await expect(instance.getConnection()).resolves.toMatchObject({ state: "connected", label: "GJC" });
    const sessions = await instance.listSessions();
    expect(sessions.map((session) => session.id)).toEqual(["s-1"]);
    instance.dispose();
  });

  it("reports the device permission so the shell can withhold control", async () => {
    const { instance } = backend(() => undefined, { permission: "view" });
    await instance.listSessions();
    await expect(instance.remoteAccess.getStatus()).resolves.toMatchObject({
      state: "connected",
      permission: "view",
    });
    instance.dispose();
  });

  it("sends a message through a control operation", async () => {
    const { instance, calls } = backend(() => completed("prompt"));
    await expect(
      instance.sendMessage("s-1", {
        text: "안녕",
        images: [{ id: "i1", name: "shot.png", mimeType: "image/png", data: "AAAA" }],
        files: [],
      }),
    ).resolves.toBe("prompt");
    const call = calls.find((value) => value.method === "POST");
    expect(call?.url).toBe(REMOTE_API.messages("s-1"));
    expect(call?.body).toMatchObject({ input: { text: "안녕" } });
    instance.dispose();
  });

  it("resolves a tool approval with the chosen option", async () => {
    const { instance, calls } = backend(() => completed(null));
    await instance.resolveToolCall("t-1", { optionId: "allow_once" });
    const call = calls.find((value) => value.method === "POST");
    expect(call?.url).toBe(REMOTE_API.toolCallDecision("t-1"));
    expect(call?.body).toMatchObject({ decision: { optionId: "allow_once" } });
    instance.dispose();
  });

  it("answers a question gate through the control route", async () => {
    const { instance, calls } = backend(() => completed(null));
    const submission = { selected: ["Yes"] };
    await instance.answerQuestion("s-1", "gate-1", submission, "gajae-gate-12345678");
    const call = calls.find((value) => value.method === "POST");
    expect(call?.url).toBe(REMOTE_API.answerQuestion("s-1", "gate-1"));
    expect(call?.body).toMatchObject({
      submission,
      idempotencyKey: "gajae-gate-12345678",
    });
    expect(call?.body).toEqual(
      expect.objectContaining({
        operationId: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u),
      }),
    );
    instance.dispose();
  });

  it("forwards runtime events to subscribers", async () => {
    const frame = `event: agent\ndata: ${JSON.stringify({
      seq: 1,
      event: { type: "session.deleted", sessionId: "s-1" },
    })}\n\n`;
    const { instance } = backend((call) =>
      call.url.includes(REMOTE_API.events) ? streamResponse([frame]) : undefined,
    );
    const received: string[] = [];
    const unsubscribe = instance.subscribe((event) => received.push(event.type));
    await vi.waitFor(() => expect(received).toEqual(["session.deleted"]));
    unsubscribe();
    instance.dispose();
  });

  it("joins streaming deltas into one publish per frame", async () => {
    const frame = (delta: string, seq: number) =>
      `event: agent\ndata: ${JSON.stringify({
        seq,
        event: {
          type: "message.delta",
          sessionId: "s-1",
          messageId: "m-1",
          delta,
          streaming: true,
        },
      })}\n\n`;
    const { instance } = backend((call) =>
      call.url.includes(REMOTE_API.events)
        ? streamResponse([frame("one ", 1), frame("two", 2)])
        : undefined,
    );
    const deltas: string[] = [];
    instance.subscribe((event) => {
      if (event.type === "message.delta") deltas.push(event.delta);
    });
    await vi.waitFor(() => expect(deltas).toEqual(["one two"]));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(deltas).toEqual(["one two"]);
    instance.dispose();
  });

  it("reads only changed transcript rows through the delta endpoint", async () => {
    const change = { kind: "patch" as const, items: [] };
    const { instance, calls } = backend((call) => {
      if (call.url === REMOTE_API.transcriptChanges("s-1"))
        return new Response(JSON.stringify({ result: change }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      return undefined;
    });
    await expect(instance.getTranscriptChanges("s-1")).resolves.toEqual(change);
    expect(calls.map((call) => call.url)).toContain(
      REMOTE_API.transcriptChanges("s-1"),
    );
    expect(calls.map((call) => call.url)).not.toContain(
      REMOTE_API.transcript("s-1"),
    );
    instance.dispose();
  });

  it("reads a transcript revision without the transcript body", async () => {
    const { instance, calls } = backend((call) => {
      if (call.url.endsWith("/transcript-revision"))
        return new Response(JSON.stringify({ result: "rev-9" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      return undefined;
    });
    await expect(instance.getTranscriptRevision("s-1")).resolves.toBe("rev-9");
    expect(calls.map((call) => call.url)).toContain(REMOTE_API.transcriptRevision("s-1"));
    expect(calls.map((call) => call.url)).not.toContain(REMOTE_API.transcript("s-1"));
    instance.dispose();
  });

  it("gives the shell a usage bridge that reads the host's limits, one object for its whole life", async () => {
    const report = { readAt: new Date(0).toISOString(), sources: [] };
    const { instance, calls } = backend((call) =>
      call.url === REMOTE_API.usage
        ? new Response(JSON.stringify({ result: report }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : undefined,
    );
    expect(instance.usage).toBe(instance.usage);
    await expect(instance.usage.read()).resolves.toEqual(report);
    expect(calls.map((call) => call.url)).toContain(REMOTE_API.usage);
    instance.dispose();
  });

  it("invalidates only watched transcripts from the replay-gap snapshot", async () => {
    const gap = `event: resync\ndata: ${JSON.stringify({ seq: 9, resync: true, reason: "gap" })}\n\n`;
    const live = liveEventStream();
    const { instance, calls } = backend(
      (call) => call.url.includes(REMOTE_API.events) ? live.response : undefined,
      { sessionIds: ["s-1", "s-2", "s-3"] },
    );
    await instance.getConnection();
    const snapshotBaseline = snapshotCount(calls);
    instance.watchTranscripts(["s-2"]);
    const received: unknown[] = [];
    instance.subscribe((event) => received.push(event));

    live.push(gap);
    await vi.waitFor(() =>
      expect(received).toEqual([
        { type: "transcript.invalidated", sessionId: "s-2" },
      ]),
    );

    const urls = calls.map((call) => call.url);
    expect(snapshotCount(calls) - snapshotBaseline).toBe(1);
    expect(urls.filter((url) => url.includes("/transcript"))).toEqual([]);
    instance.dispose();
  });

  it("retries a failed replay-gap snapshot before invalidating", async () => {
    const gap = `event: resync\ndata: ${JSON.stringify({ seq: 9, resync: true, reason: "gap" })}\n\n`;
    const live = liveEventStream();
    let replayStarted = false;
    let replaySnapshots = 0;
    const { instance, calls } = backend((call) => {
      if (call.url.includes(REMOTE_API.events)) return live.response;
      if (call.url.endsWith(REMOTE_API.state)) {
        if (replayStarted && ++replaySnapshots === 1)
          return new Response(JSON.stringify({ error: { code: "unavailable" } }), { status: 502 });
      }
      return undefined;
    });
    await instance.getConnection();
    const snapshotBaseline = snapshotCount(calls);
    replayStarted = true;
    instance.watchTranscripts(["s-1"]);
    const invalidated: string[] = [];
    const failures: unknown[] = [];
    instance.subscribe((event) => {
      if (event.type === "transcript.invalidated") invalidated.push(event.sessionId);
      if (event.type === "connection.updated" && event.connection.state === "error")
        failures.push(event);
    });

    live.push(gap);
    await vi.waitFor(() => expect(invalidated).toEqual(["s-1"]), { timeout: 2000 });
    expect(snapshotCount(calls) - snapshotBaseline).toBe(2);
    expect(failures).toEqual([]);
    expect(calls.map((call) => call.url).filter((url) => url.includes("/transcript"))).toEqual([]);
    instance.dispose();
  });

  it("takes another snapshot when a replay gap arrives during repair", async () => {
    const gap = `event: resync\ndata: ${JSON.stringify({ seq: 9, resync: true, reason: "gap" })}\n\n`;
    const live = liveEventStream();
    let releaseSnapshot!: (response: Response) => void;
    const pendingSnapshot = new Promise<Response>((resolve) => {
      releaseSnapshot = resolve;
    });
    let replayStarted = false;
    let replaySnapshots = 0;
    const { instance, calls } = backend((call) => {
      if (call.url.includes(REMOTE_API.events)) return live.response;
      if (call.url.endsWith(REMOTE_API.state)) {
        if (replayStarted && ++replaySnapshots === 1)
          return pendingSnapshot as unknown as Response;
      }
      return undefined;
    });
    await instance.getConnection();
    const snapshotBaseline = snapshotCount(calls);
    replayStarted = true;
    instance.watchTranscripts(["s-1"]);
    const invalidated: string[] = [];
    instance.subscribe((event) => {
      if (event.type === "transcript.invalidated") invalidated.push(event.sessionId);
    });

    live.push(gap);
    await vi.waitFor(() => expect(snapshotCount(calls) - snapshotBaseline).toBe(1));
    live.push(gap);
    releaseSnapshot(
      new Response(
        JSON.stringify({
          connection: {
            state: "connected",
            backend: "gjc",
            label: "GJC",
            detail: "원격",
            workspace: "/tmp/ws",
          },
          sessions: [{ id: "s-1", title: "세션" }],
          device: { id: "d-1", name: "iPhone", permission: "control" },
          server: { version: "0.1.0", time: new Date(0).toISOString(), workspace: "/tmp/ws", protocol: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await vi.waitFor(() => expect(invalidated).toEqual(["s-1", "s-1"]), { timeout: 2000 });
    expect(snapshotCount(calls) - snapshotBaseline).toBe(2);
    expect(calls.map((call) => call.url).filter((url) => url.includes("/transcript"))).toEqual([]);
    instance.dispose();
  });

  it("reports an incomplete cache after every replay-gap snapshot fails", async () => {
    const gap = `event: resync\ndata: ${JSON.stringify({ seq: 9, resync: true, reason: "gap" })}\n\n`;
    const live = liveEventStream();
    let replayStarted = false;
    const { instance, calls } = backend((call) => {
      if (call.url.includes(REMOTE_API.events)) return live.response;
      if (call.url.endsWith(REMOTE_API.state) && replayStarted)
        return new Response(JSON.stringify({ error: { code: "unavailable" } }), { status: 502 });
      return undefined;
    });
    await instance.getConnection();
    const snapshotBaseline = snapshotCount(calls);
    replayStarted = true;
    instance.watchTranscripts(["s-1"]);
    const invalidated: string[] = [];
    const connections: Array<{ state: string; detail: string }> = [];
    instance.subscribe((event) => {
      if (event.type === "transcript.invalidated") invalidated.push(event.sessionId);
      if (event.type === "connection.updated")
        connections.push({ state: event.connection.state, detail: event.connection.detail });
    });

    live.push(gap);
    await vi.waitFor(() => expect(connections).toHaveLength(1), { timeout: 3000 });
    expect(invalidated).toEqual([]);
    expect(connections[0]).toMatchObject({ state: "error" });
    expect(connections[0]?.detail).toContain("동기화에 실패");
    expect(snapshotCount(calls) - snapshotBaseline).toBe(3);
    expect(calls.map((call) => call.url).filter((url) => url.includes("/transcript"))).toEqual([]);
    instance.dispose();
  });

  it("refuses desktop-only work with a reason instead of an empty success", async () => {
    const { instance, calls } = backend(() => undefined);
    const desktopOnly = [
      () => instance.hideSession("s-1"),
      () => instance.deleteSession("s-1"),
      () => instance.compactSession("s-1"),
      () => instance.commitChanges("s-1", "message"),
      () => instance.pushChanges("s-1"),
      () => instance.previewFile("s-1", "/tmp/ws/a.png"),
      () => instance.refreshRuntimeState("s-1"),
    ];
    for (const attempt of desktopOnly) await expect(attempt()).rejects.toThrow("데스크톱 앱");
    for (const attempt of desktopOnly) {
      const error = await attempt().then(
        () => undefined,
        (rejected: unknown) => rejected,
      );
      expect(isAdvisoryMessage(humanErrorMessage(error))).toBe(true);
    }
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    instance.dispose();
  });

  it("names what the phone cannot do, so the window draws no control that only answers \"desktop only\"", () => {
    const { instance } = backend(() => undefined);
    expect([...instance.unsupportedActions].sort()).toEqual(
      ["removeSession", "forkSession", "resumeSession", "compactSession", "cycleThinking", "goalControl", "gitWrite"].sort(),
    );
    expect(REMOTE_UNSUPPORTED_ACTIONS.size).toBe(BACKEND_ACTIONS.length - 4);
    instance.dispose();
  });

  it("reports an unreachable host as a connection failure, not as fabricated data", async () => {
    const instance = new RemoteAgentBackend({
      baseUrl: "",
      storage: storage(),
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      reconnect: { minDelayMs: 2, maxDelayMs: 4, jitter: () => 0 },
    });
    await expect(instance.getConnection()).rejects.toThrow("호스트에 연결할 수 없습니다");
    await expect(instance.listSessions()).rejects.toThrow("호스트에 연결할 수 없습니다");
    instance.dispose();
  });

  it("uses the documented storage key for the device token", () => {
    expect(TOKEN_STORAGE_KEY).toBe("gajae.remote.token");
  });
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("session management from a phone (design M5)", () => {
  it("starts a session at the host with only the fields the host reads, under one operation ID", async () => {
    const created = { id: "new-1", title: "폰", workspace: "/tmp/ws", runtime: "gjc" };
    const { instance, calls } = backend((call) => (call.url.endsWith(REMOTE_API.sessions) ? completed(created) : undefined));
    await expect(
      instance.createSession({
        runtime: "gjc",
        title: "폰",
        workspace: "/tmp/ws",
        isolation: "worktree",
        worktreeBranch: "feature",
        launch: { model: "opus" },
        surface: "terminal",
      }),
    ).resolves.toMatchObject({ id: "new-1" });
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(REMOTE_API.sessions);
    const body = posts[0]!.body as { operationId: string; input: unknown };
    expect(body.operationId).toMatch(/^op-/u);
    expect(body.input).toEqual({ workspace: "/tmp/ws", runtime: "gjc", title: "폰" });
    instance.dispose();
  });

  it("renames, changes a setting, and lists the folders through the host", async () => {
    const { instance, calls } = backend((call) => {
      if (call.url === REMOTE_API.sessionRoots) return json({ result: [{ root: "/tmp/ws", name: "ws" }] });
      if (call.method === "POST") return completed(null);
      return undefined;
    });
    await instance.renameSession("s-1", "새 이름");
    await instance.setSessionConfig("s-1", "model", "b");
    await expect(instance.listSessionRoots()).resolves.toEqual([{ root: "/tmp/ws", name: "ws" }]);
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual([REMOTE_API.rename("s-1"), REMOTE_API.sessionConfig("s-1")]);
    expect(posts[0]!.body).toMatchObject({ title: "새 이름" });
    expect(posts[1]!.body).toMatchObject({ configId: "model", value: "b" });
    instance.dispose();
  });

  it("fills the composer's model menu from the host's last list when a session opens", async () => {
    const options = [
      { id: "model", name: "모델", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }] },
    ];
    const { instance } = backend((call) => {
      if (call.url === REMOTE_API.context("s-1")) return json({ result: { ok: true } });
      if (call.url === REMOTE_API.sessionConfigOptions("s-1")) return json({ result: options });
      return undefined;
    });
    const events: unknown[] = [];
    instance.subscribe((event) => {
      if (event.type === "session.config") events.push(event);
    });
    await instance.refreshSessionContext("s-1");
    await vi.waitFor(() => expect(events).toEqual([{ type: "session.config", sessionId: "s-1", options }]));
    instance.dispose();
  });

  it("keeps a session's mode out of the composer, since the host refuses a mode change from a phone", async () => {
    const model = { id: "model", name: "모델", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }] };
    const mode = { id: "mode", name: "모드", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] };
    const { instance } = backend((call) => {
      if (call.url === REMOTE_API.context("s-1")) return json({ result: { ok: true } });
      if (call.url === REMOTE_API.sessionConfigOptions("s-1")) return json({ result: [model, mode] });
      return undefined;
    });
    const events: unknown[] = [];
    instance.subscribe((event) => {
      if (event.type === "session.config") events.push(event);
    });
    await instance.refreshSessionContext("s-1");
    await vi.waitFor(() => expect(events).toEqual([{ type: "session.config", sessionId: "s-1", options: [model] }]));
    instance.dispose();
  });
});

describe("files and search from a phone (design M6)", () => {
  it("reads a session's folder, its @ names and the search through the host, never as a control", async () => {
    const { instance, calls } = backend((call) => {
      if (call.url.startsWith(REMOTE_API.sessionFiles("s-1"))) return json({ result: { directory: "src", entries: [] } });
      if (call.url.startsWith(REMOTE_API.sessionFile("s-1"))) return json({ result: { path: "a.ts", name: "a.ts", kind: "text", size: 1, text: "a" } });
      if (call.url === REMOTE_API.workspaceFiles("s-1")) return json({ result: { files: ["a.ts"], truncated: false, source: "git" } });
      if (call.url.startsWith(REMOTE_API.search)) return json({ result: [] });
      return undefined;
    });
    await expect(instance.listSessionFiles("s-1", "src")).resolves.toEqual({ directory: "src", entries: [] });
    await expect(instance.readSessionFile("s-1", "a.ts")).resolves.toMatchObject({ text: "a" });
    await expect(instance.listMentionFiles("s-1")).resolves.toMatchObject({ files: ["a.ts"] });
    await expect(instance.searchTranscripts("배포", 40)).resolves.toEqual([]);
    await expect(instance.searchSessions("배포", 20)).resolves.toEqual([]);
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(calls.map((call) => call.url).filter((url) => url !== REMOTE_API.events && url !== REMOTE_API.state)).toEqual([
      `${REMOTE_API.sessionFiles("s-1")}?path=src`,
      `${REMOTE_API.sessionFile("s-1")}?path=a.ts`,
      REMOTE_API.workspaceFiles("s-1"),
      `${REMOTE_API.search}?q=%EB%B0%B0%ED%8F%AC&scope=transcripts&limit=40`,
      `${REMOTE_API.search}?q=%EB%B0%B0%ED%8F%AC&scope=sessions&limit=20`,
    ]);
    instance.dispose();
  });
});

const delegationRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  requestId: id,
  conductorSessionId: "s-1",
  agent: "claude",
  access: "read",
  title: id,
  state: "running",
  createdAt: 1,
  updatedAt: 1,
  activityAt: 1,
  seq: 1,
  reportedSeq: 0,
  ...extra,
});

const status = (code: number, body: unknown) =>
  new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json" } });

const boardAnswer = (records: unknown[], autoWakeOff: string[] = []) => json({ result: { records, autoWakeOff } });

const emptyTerminals = () => json({ sessions: [] });

function delegationBackend(delegations: () => Response | Promise<Response>, extra: (call: Call) => Response | undefined = () => undefined) {
  const stream = liveEventStream();
  let streams = 0;
  const made = backend((call) => {
    if (call.url.includes(REMOTE_API.events)) return streams++ === 0 ? stream.response : undefined;
    if (call.url === REMOTE_API.delegations) return delegations() as Response;
    if (call.url === REMOTE_API.terminals) return emptyTerminals();
    return extra(call);
  });
  let seq = 0;
  const emit = (event: unknown) => {
    seq += 1;
    stream.push(`event: agent\ndata: ${JSON.stringify({ seq, event })}\n\n`);
  };
  return { ...made, emit };
}

describe("the agents a phone can start", () => {
  it("hands the host's list to the new session window", async () => {
    const claude = { id: "claude", name: "Claude Code", installed: true, runtime: "herdr", surface: "terminal" };
    const { instance } = backend((call) => (call.url === REMOTE_API.agents ? json({ result: [claude] }) : undefined));
    await expect(instance.listStartableAgents()).resolves.toEqual([claude]);
    instance.dispose();
  });
});

describe("remote delegations", () => {
  it("offers the board once the first session list is in", async () => {
    const { instance } = delegationBackend(() => boardAnswer([delegationRow("dlg-1")], ["s-2"]));
    expect(instance.delegations).toBeUndefined();
    await instance.listSessions();
    const board = instance.delegations!;
    expect(board.list().map((row) => row.id)).toEqual(["dlg-1"]);
    expect(board.autoWake("s-1")).toBe(true);
    expect(board.autoWake("s-2")).toBe(false);
    expect(instance.delegations).toBe(board);
    instance.dispose();
  });

  it("stays without a board on a Mac that does not have the feature", async () => {
    const { instance } = delegationBackend(() => status(404, { error: { code: "not-found", message: "Unknown endpoint" } }));
    await expect(instance.listSessions()).resolves.toHaveLength(1);
    expect(instance.delegations).toBeUndefined();
    instance.dispose();
  });

  it("follows changes from the event stream without passing them on as agent events", async () => {
    const { instance, emit } = delegationBackend(() => boardAnswer([delegationRow("dlg-1")]));
    const events: unknown[] = [];
    instance.subscribe((event) => events.push(event));
    await instance.listSessions();
    const seen: string[] = [];
    instance.delegations!.onChanged((records) => seen.push(records.map((row) => row.state).join(",")));
    emit({
      type: "delegations.updated",
      delegations: { records: [delegationRow("dlg-1", { state: "completed", seq: 2 })], autoWakeOff: [] },
    });
    await vi.waitFor(() => expect(seen).toEqual(["completed"]));
    expect(instance.delegations!.list()[0]!.state).toBe("completed");
    expect(events).toEqual([]);
    instance.dispose();
  });

  it("does not let a slow snapshot overwrite a newer update", async () => {
    let release!: (response: Response) => void;
    let asked = 0;
    const { instance, emit } = delegationBackend(() => {
      asked += 1;
      if (asked === 1) return boardAnswer([delegationRow("dlg-1")]);
      return new Promise<Response>((resolve) => {
        release = resolve;
      }) as unknown as Response;
    });
    await instance.listSessions();
    await instance.listSessions();
    await vi.waitFor(() => expect(asked).toBe(2));
    emit({
      type: "delegations.updated",
      delegations: { records: [delegationRow("dlg-1", { state: "failed", seq: 2 })], autoWakeOff: [] },
    });
    await vi.waitFor(() => expect(instance.delegations!.list()[0]!.state).toBe("failed"));
    release(boardAnswer([delegationRow("dlg-1")]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(instance.delegations!.list()[0]!.state).toBe("failed");
    instance.dispose();
  });

  it("reads the board again when the app reconnects or the screen lists sessions again", async () => {
    let state = "running";
    let asked = 0;
    const { instance } = delegationBackend(() => {
      asked += 1;
      return boardAnswer([delegationRow("dlg-1", { state })]);
    });
    await instance.listSessions();
    const seen: string[] = [];
    instance.delegations!.onChanged((records) => seen.push(records[0]!.state));
    state = "completed";
    await instance.reconnect();
    await vi.waitFor(() => expect(seen).toEqual(["completed"]));
    state = "failed";
    await instance.listSessions();
    await vi.waitFor(() => expect(seen).toEqual(["completed", "failed"]));
    expect(asked).toBe(3);
    await instance.listSessions();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toEqual(["completed", "failed"]);
    instance.dispose();
  });

  it("saves the auto wake switch, and keeps it as it was when the host refuses", async () => {
    let refuse = false;
    const { instance, calls } = delegationBackend(
      () => boardAnswer([delegationRow("dlg-1")]),
      (call) => {
        if (!call.url.endsWith("/auto-wake")) return undefined;
        if (!refuse) return completed(null);
        return json({ operationId: "op-test000001", state: "failed", message: "This device is view-only", at: "" });
      },
    );
    await instance.listSessions();
    const board = instance.delegations!;
    await board.setAutoWake("s-1", false);
    expect(board.autoWake("s-1")).toBe(false);
    refuse = true;
    await expect(board.setAutoWake("s-1", true)).rejects.toThrow("view-only");
    expect(board.autoWake("s-1")).toBe(false);
    expect(calls.filter((call) => call.url.endsWith("/auto-wake")).map((call) => call.body)).toMatchObject([
      { enabled: false },
      { enabled: true },
    ]);
    instance.dispose();
  });

  it("does not ask for the board while the device is not paired", async () => {
    const calls: string[] = [];
    const unpaired = new RemoteAgentBackend({
      baseUrl: "",
      storage: { read: () => null, write: () => undefined, clear: () => undefined },
      fetchImpl: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return status(401, { error: { code: "unauthorized", message: "no" } });
      }) as typeof fetch,
    });
    await expect(unpaired.listSessions()).rejects.toThrow();
    await expect(unpaired.reconnect()).rejects.toThrow();
    await unpaired.remoteAccess.refresh();
    expect(calls.filter((url) => url.includes(REMOTE_API.delegations))).toEqual([]);
    unpaired.dispose();
  });

  it("drops the board when the device is forgotten", async () => {
    const { instance } = delegationBackend(() => boardAnswer([delegationRow("dlg-1")]));
    await instance.listSessions();
    expect(instance.delegations).toBeDefined();
    instance.remoteAccess.forget();
    expect(instance.delegations).toBeUndefined();
    instance.dispose();
  });

  it("asks for a conductor session only when told to, and never sends a delegation", async () => {
    const { instance, calls } = delegationBackend(
      () => boardAnswer([]),
      () => completed({ id: "new" }),
    );
    await instance.createSession({
      workspace: "/tmp/ws",
      runtime: "gjc",
      isolation: "workspace",
      orchestrator: true,
      delegation: { access: "write" },
    });
    await instance.createSession({ workspace: "/tmp/ws", runtime: "gjc", isolation: "workspace", orchestrator: false });
    const sent = calls.filter((call) => call.url === REMOTE_API.sessions).map((call) => (call.body as { input: unknown }).input);
    expect(sent).toEqual([
      { workspace: "/tmp/ws", runtime: "gjc", orchestrator: true },
      { workspace: "/tmp/ws", runtime: "gjc" },
    ]);
    instance.dispose();
  });
});

describe("folder trust from a phone", () => {
  it("answers the card through the host", async () => {
    const { instance, calls } = backend((call) =>
      call.url === REMOTE_API.trust("s-1") ? completed("cancelled") : undefined,
    );
    await expect(instance.answerTrust("s-1", "card-1", "cancel")).resolves.toBe("cancelled");
    expect(calls.find((call) => call.url === REMOTE_API.trust("s-1"))!.body).toMatchObject({
      promptId: "card-1",
      decision: "cancel",
    });
    instance.dispose();
  });
});
