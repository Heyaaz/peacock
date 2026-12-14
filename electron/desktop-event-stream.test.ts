import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../shared/agent-contract.js";
import { DesktopEventStream, EVENT_BUFFER_LIMIT } from "./desktop-event-stream.js";


const WAIT_MS = 3000;
const POLL_MS = 10;

function event(id: string): AgentEvent {
  return { type: "session.deleted", sessionId: id };
}

class StreamClient {
  readonly frames: string[] = [];
  readonly names: string[] = [];
  readonly data: string[] = [];
  readonly ids: number[] = [];
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  ended = false;
  private readonly tracker: StopTracker;
  private readonly chunks: string[] = [];
  private readonly response: IncomingMessage;
  private pending = "";

  constructor(response: IncomingMessage) {
    this.response = response;
    this.status = response.statusCode ?? 0;
    this.headers = response.headers;
    this.tracker = new StopTracker();
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      this.chunks.push(chunk);
      this.pending += chunk;
      let separator = this.pending.indexOf("\n\n");
      while (separator !== -1) {
        this.readFrame(this.pending.slice(0, separator));
        this.pending = this.pending.slice(separator + 2);
        separator = this.pending.indexOf("\n\n");
      }
      this.tracker.notify();
    });
    const finished = (): void => {
      this.ended = true;
      this.tracker.notify();
    };
    response.on("end", finished);
    response.on("error", finished);
  }

  get body(): string {
    return this.chunks.join("");
  }

  async waitForFrames(count: number): Promise<void> {
    await this.tracker.waitUntil(
      () => this.frames.length >= count,
      `${count} frames`,
    );
  }

  async waitForEnd(): Promise<void> {
    await this.tracker.waitUntil(() => this.ended, "the response to end");
  }

  close(): void {
    this.response.destroy();
  }

  private readFrame(frame: string): void {
    let name = "";
    let id = -1;
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) name = line.slice("event:".length).trim();
      else if (line.startsWith("id:"))
        id = Number.parseInt(line.slice("id:".length).trim(), 10);
      else if (line.startsWith("data:"))
        data.push(line.slice("data:".length).trimStart());
    }
    this.frames.push(frame);
    this.names.push(name);
    this.ids.push(id);
    this.data.push(data.join("\n"));
  }
}
class StopTracker {
  private readonly waiters = new Set<() => void>();

  notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  async waitUntil(ready: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, POLL_MS);
        this.waiters.add(wake);
      });
    }
  }
}

interface StreamOptions {
  token?: string | null;
  path?: string;
  since?: number;
  host?: string;
  method?: string;
}

function openStream(
  stream: DesktopEventStream,
  options: StreamOptions = {},
): Promise<StreamClient> {
  const descriptor = stream.descriptor;
  if (!descriptor)
    return Promise.reject(new Error("The event stream is not listening"));
  const path =
    options.path ??
    `/events${options.since === undefined ? "" : `?since=${options.since}`}`;
  const headers: Record<string, string> = {};
  if (options.token !== null)
    headers.Authorization = `Bearer ${options.token ?? descriptor.token}`;
  if (options.host) headers.Host = options.host;
  return new Promise<StreamClient>((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: descriptor.port,
        path,
        method: options.method ?? "GET",
        headers,
      },
      (response) => resolve(new StreamClient(response)),
    );
    request.on("error", reject);
    request.end();
  });
}

function rawRequest(port: number, payload: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk: string) => {
      response += chunk;
      const match = /^HTTP\/1\.[01] (\d{3})/u.exec(response);
      if (match) {
        socket.destroy();
        resolve(Number.parseInt(match[1], 10));
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      if (!response) reject(new Error("The listener closed without a response"));
    });
  });
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = createNetServer();
    server.on("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

const streams: DesktopEventStream[] = [];

function createStream(
  options?: ConstructorParameters<typeof DesktopEventStream>[1],
): DesktopEventStream {
  const stream = new DesktopEventStream(undefined, options);
  streams.push(stream);
  return stream;
}

afterEach(async () => {
  for (const stream of streams.splice(0)) await stream.close();
});

describe("the desktop event stream", () => {
  it("writes each event as its own frame while the response is still open", async () => {
    const stream = createStream();
    const descriptor = await stream.start("window:1");
    expect(typeof descriptor.token).toBe("string");
    expect(descriptor.token.length).toBeGreaterThan(20);
    const client = await openStream(stream);
    expect(client.status).toBe(200);
    expect(String(client.headers["content-type"])).toContain(
      "text/event-stream",
    );

    stream.publish(event("first"));
    await client.waitForFrames(1);
    expect(client.ended).toBe(false);
    expect(JSON.parse(client.data[0])).toEqual(event("first"));

    stream.publish(event("second"));
    await client.waitForFrames(2);
    expect(JSON.parse(client.data[1])).toEqual(event("second"));

    stream.publish(event("third"));
    await client.waitForFrames(3);
    expect(client.ids).toEqual([1, 2, 3]);
    expect(client.ended).toBe(false);
    expect(client.names).toEqual(["", "", ""]);
    client.close();
  });

  it("refuses a request without the process secret before a frame exists", async () => {
    const stream = createStream();
    const descriptor = await stream.start("window:1");
    const missing = await openStream(stream, { token: null });
    const wrong = await openStream(stream, { token: "not-the-process-secret" });
    const queryString = await openStream(stream, {
      token: null,
      path: `/events?token=${descriptor.token}`,
    });
    for (const client of [missing, wrong, queryString]) {
      await client.waitForEnd();
      expect(client.status).toBe(401);
      expect(client.frames).toEqual([]);
      expect(String(client.headers["content-type"])).toContain(
        "application/json",
      );
    }
    expect(JSON.parse(missing.body)).toMatchObject({
      error: { code: "unauthorized" },
    });
    const rebound = await openStream(stream, { host: "gajae.example" });
    await rebound.waitForEnd();
    expect(rebound.status).toBe(403);
    expect(rebound.frames).toEqual([]);
  });

  it("answers a Host header that cannot be a URL base instead of crashing the listener", async () => {
    const stream = createStream();
    await stream.start("window:1");
    const malformed = await openStream(stream, { host: "[" });
    await malformed.waitForEnd();
    expect(malformed.status).toBe(403);
    expect(JSON.parse(malformed.body)).toMatchObject({
      error: { code: "forbidden" },
    });

    const client = await openStream(stream);
    expect(client.status).toBe(200);
    stream.publish(event("after-malformed-host"));
    await client.waitForFrames(1);
    expect(JSON.parse(client.data[0])).toEqual(event("after-malformed-host"));
    client.close();
  });

  it("answers an unparseable request target with 400 and keeps serving", async () => {
    const stream = createStream();
    const descriptor = await stream.start("window:1");
    const status = await rawRequest(
      descriptor.port,
      `GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${descriptor.port}\r\nAuthorization: Bearer ${descriptor.token}\r\n\r\n`,
    );
    expect(status).toBe(400);

    const client = await openStream(stream);
    expect(client.status).toBe(200);
    client.close();
  });

  it("answers the preflight a cross-origin bearer fetch needs without opening a stream", async () => {
    const stream = createStream();
    await stream.start("window:1");
    const preflight = await openStream(stream, {
      token: null,
      method: "OPTIONS",
    });
    await preflight.waitForEnd();
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(String(preflight.headers["access-control-allow-headers"])).toContain(
      "Authorization",
    );
    expect(preflight.frames).toEqual([]);
    expect(stream.clientCount).toBe(0);
  });

  it("drops a client that disconnects and keeps fanning out", async () => {
    const stream = createStream();
    await stream.start("window:1");
    const kept = await openStream(stream);
    const dropped = await openStream(stream);
    stream.publish(event("before"));
    await kept.waitForFrames(1);
    await dropped.waitForFrames(1);
    expect(stream.clientCount).toBe(2);

    dropped.close();
    await new StopTracker().waitUntil(
      () => stream.clientCount === 1,
      "the closed client to leave the fan-out",
    );
    expect(() => stream.publish(event("after"))).not.toThrow();
    await kept.waitForFrames(2);
    expect(JSON.parse(kept.data[1])).toEqual(event("after"));
    kept.close();
  });

function openSilentStream(
  stream: DesktopEventStream,
): Promise<ReturnType<typeof createConnection>> {
  const descriptor = stream.descriptor;
  if (!descriptor) return Promise.reject(new Error("The event stream is not listening"));
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: descriptor.port });
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(
        `GET /events HTTP/1.1\r\nHost: 127.0.0.1:${descriptor.port}\r\nAuthorization: Bearer ${descriptor.token}\r\n\r\n`,
      );
      socket.pause();
      resolve(socket);
    });
  });
}

  it("drops a client that stops reading instead of buffering without bound", async () => {
    const stream = createStream({ stalledStreamMs: 50 });
    await stream.start("window:1");
    const stalled = await openSilentStream(stream);
    const tracker = new StopTracker();
    await tracker.waitUntil(
      () => stream.clientCount === 1,
      "the silent client to attach",
    );
    const large = event("x".repeat(64 * 1024));
    for (let index = 0; index < 100 && stream.clientCount > 0; index += 1) {
      stream.publish(large);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await tracker.waitUntil(
      () => stream.clientCount === 0,
      "the stalled client to be dropped",
    );
    expect(stream.bufferedFrameCount).toBeGreaterThan(0);
    stalled.destroy();
  });

  it("replays exactly the frames after ?since=", async () => {
    const stream = createStream();
    await stream.start("window:1");
    for (const id of ["one", "two", "three"]) stream.publish(event(id));

    const client = await openStream(stream, { since: 1 });
    await client.waitForFrames(2);
    expect(client.ids).toEqual([2, 3]);
    expect(client.data.map((value) => JSON.parse(value))).toEqual([
      event("two"),
      event("three"),
    ]);
    stream.publish(event("four"));
    await client.waitForFrames(3);
    expect(client.ids).toEqual([2, 3, 4]);
    expect(client.names).toEqual(["", "", ""]);
    client.close();
  });

  it("replays frames past the output cap in order, at the socket's pace", async () => {
    const stream = createStream();
    await stream.start("window:1");
    stream.publish(event("x".repeat(1536 * 1024)));
    for (const id of ["two", "three", "four"])
      stream.publish(event("y".repeat(600 * 1024)));
    const client = await openStream(stream, { since: 0 });
    await client.waitForFrames(4);
    expect(client.ids).toEqual([1, 2, 3, 4]);
    expect(client.ended).toBe(false);
    stream.publish(event("five"));
    await client.waitForFrames(5);
    expect(client.ids).toEqual([1, 2, 3, 4, 5]);
    expect(JSON.parse(client.data[4]!)).toEqual(event("five"));
    client.close();
  });

  it("keeps a live client attached through a frame larger than the cap", async () => {
    const stream = createStream();
    await stream.start("window:1");
    const client = await openStream(stream);
    const tracker = new StopTracker();
    await tracker.waitUntil(() => stream.clientCount === 1, "the client to attach");
    stream.publish(event("x".repeat(1536 * 1024)));
    stream.publish(event("after"));
    await client.waitForFrames(2);
    expect(client.ids).toEqual([1, 2]);
    expect(JSON.parse(client.data[1]!)).toEqual(event("after"));
    expect(stream.clientCount).toBe(1);
    client.close();
  });

  it("answers a resync frame when ?since= is older than the buffer", async () => {
    const stream = createStream();
    await stream.start("window:1");
    for (let index = 0; index <= EVENT_BUFFER_LIMIT; index += 1)
      stream.publish(event(String(index)));
    expect(stream.bufferedFrameCount).toBe(EVENT_BUFFER_LIMIT);

    const behind = await openStream(stream, { since: 0 });
    await behind.waitForFrames(1);
    expect(behind.names).toEqual(["resync"]);
    expect(JSON.parse(behind.data[0])).toMatchObject({
      resync: true,
      seq: EVENT_BUFFER_LIMIT + 1,
    });

    stream.publish(event("after"));
    await behind.waitForFrames(2);
    expect(JSON.parse(behind.data[1])).toEqual(event("after"));
    behind.close();

    const covered = await openStream(stream, { since: EVENT_BUFFER_LIMIT });
    await covered.waitForFrames(2);
    expect(covered.ids).toEqual([
      EVENT_BUFFER_LIMIT + 1,
      EVENT_BUFFER_LIMIT + 2,
    ]);
    expect(covered.names).toEqual(["", ""]);
    expect(JSON.parse(covered.data[1])).toEqual(event("after"));
    covered.close();
  });

  it("refuses a second listener for the same window and releases the port on close", async () => {
    const stream = createStream();
    const descriptor = await stream.start("window:1");
    await expect(stream.start("window:1")).rejects.toThrow(
      /already listening for window:1/u,
    );
    const secondWindow = await stream.start("window:2");
    expect(secondWindow.port).toBe(descriptor.port);
    expect(secondWindow.token).toBe(descriptor.token);
    const other = createStream();
    expect((await other.start("window:1")).token).not.toBe(descriptor.token);

    const client = await openStream(stream);
    await stream.close();
    expect(stream.descriptor).toBeUndefined();
    expect(stream.clientCount).toBe(0);
    expect(await portIsFree(descriptor.port)).toBe(true);
    await client.waitForEnd();
    expect(client.ended).toBe(true);
  });

  it("hands a window the cursor taken when it was created, then the current position", async () => {
    const stream = createStream();
    const created = await stream.start("window:1");
    stream.publish(event("while-loading"));
    const attach = await stream.descriptorFor("window:1");
    expect(attach.seq).toBe(created.seq);
    const client = await openStream(stream, { since: attach.seq });
    await client.waitForFrames(1);
    expect(JSON.parse(client.data[0])).toEqual(event("while-loading"));

    const reload = await stream.descriptorFor("window:1");
    expect(reload.seq).toBe(1);
    client.close();
  });
});
