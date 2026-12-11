import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_API, type RemoteTerminalViewEnd } from "../../shared/remote-protocol";
import { RemoteClient, RemoteRequestError, type SseFrame, type TokenStorage } from "./client";
import { inputChunk, isAutomaticReply, openRemoteTerminal } from "./terminal-connection";

/**
 * A phone's live view of another computer's terminal (mobile M4), on the phone's side: typing goes one request
 * at a time, in order, never twice; the stream's frames and refusals become the view's ends.
 */

afterEach(() => {
  vi.useRealTimers();
});

interface Post {
  input: { attachId: string; seq: number; data: string };
  resolve(value: { applied: boolean; seq: number }): void;
  reject(error: unknown): void;
}

function fakeClient() {
  let onFrame: (frame: SseFrame) => void = () => {};
  let onEnd: (refusal?: RemoteRequestError) => void = () => {};
  const posts: Post[] = [];
  let stopped = 0;
  const client = {
    openTerminalStream(_sessionId: string, frame: (frame: SseFrame) => void, end: (refusal?: RemoteRequestError) => void) {
      onFrame = frame;
      onEnd = end;
      return () => {
        stopped += 1;
      };
    },
    terminalInput(_sessionId: string, input: Post["input"]) {
      return new Promise<{ applied: boolean; seq: number }>((resolve, reject) => posts.push({ input, resolve, reject }));
    },
  };
  return {
    client,
    posts,
    frame: (event: string, data: unknown) => onFrame({ event, data }),
    end: (refusal?: RemoteRequestError) => onEnd(refusal),
    stopped: () => stopped,
  };
}

function view(options: { retryMs?: number; graceMs?: number } = { retryMs: 0, graceMs: 0 }) {
  const fake = fakeClient();
  const ready: Array<{ cols: number; rows: number }> = [];
  const output: string[] = [];
  const ends: RemoteTerminalViewEnd[] = [];
  let uncertain = 0;
  const connection = openRemoteTerminal(
    fake.client,
    "terminal-air",
    {
      onReady: (grid) => ready.push(grid),
      onOutput: (data) => output.push(data),
      onUncertain: () => (uncertain += 1),
      onEnd: (end) => ends.push(end),
    },
    options,
  );
  return { ...fake, connection, ready, output, ends, uncertain: () => uncertain };
}

const ATTACH = "0b7d3a1e-6a54-4c43-9e1f-3d2a5b6c7d8e";
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async (): Promise<void> => {
  for (let index = 0; index < 5; index += 1) await tick();
};

describe("openRemoteTerminal", () => {
  it("is ready at the host's size and shows the terminal's output", () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 120, rows: 36 });
    live.frame("output", { d: "$ " });
    expect(live.ready).toEqual([{ cols: 120, rows: 36 }]);
    expect(live.output).toEqual(["$ "]);
  });

  it("holds typing until the hello, then sends one request at a time and joins what waited", async () => {
    const live = view();
    live.connection.send("a");
    expect(live.posts).toEqual([]);
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    expect(live.posts.map((post) => post.input)).toEqual([{ attachId: ATTACH, seq: 1, data: "a" }]);
    live.connection.send("b");
    live.connection.send("c");
    expect(live.posts).toHaveLength(1);
    live.posts[0]!.resolve({ applied: true, seq: 1 });
    await settle();
    expect(live.posts.map((post) => post.input)).toEqual([
      { attachId: ATTACH, seq: 1, data: "a" },
      { attachId: ATTACH, seq: 2, data: "bc" },
    ]);
  });

  it("never sends an unanswered input again: it says so, and the next one skips its number", async () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.send("rm -rf build\r");
    live.posts[0]!.reject(new RemoteRequestError("no answer", { uncertain: true }));
    await settle();
    expect(live.uncertain()).toBe(1);
    expect(live.posts).toHaveLength(1);
    live.connection.send("ls\r");
    await settle();
    expect(live.posts.map((post) => post.input)).toEqual([
      { attachId: ATTACH, seq: 1, data: "rm -rf build\r" },
      { attachId: ATTACH, seq: 2, data: "ls\r" },
    ]);
  });

  it("tries an input refused for going too fast again as the same number, with what was typed meanwhile", async () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.send("a");
    live.connection.send("b");
    live.posts[0]!.reject(new RemoteRequestError("slow down", { status: 429 }));
    await settle();
    expect(live.posts.map((post) => post.input)).toEqual([
      { attachId: ATTACH, seq: 1, data: "a" },
      { attachId: ATTACH, seq: 1, data: "ab" },
    ]);
    expect(live.ends).toEqual([]);
  });

  it("splits a long paste into requests the host takes, in order", async () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.send("x".repeat(20_000));
    for (let index = 0; index < 3; index += 1) {
      live.posts[index]!.resolve({ applied: true, seq: index + 1 });
      await settle();
    }
    expect(live.posts.map((post) => [post.input.seq, post.input.data.length])).toEqual([
      [1, 8192],
      [2, 8192],
      [3, 3616],
    ]);
  });

  it("never splits a surrogate pair between two requests", async () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    // the 8192nd code unit is the first half of an emoji
    const paste = `${"x".repeat(8191)}😀${"y".repeat(10)}`;
    live.connection.send(paste);
    live.posts[0]!.resolve({ applied: true, seq: 1 });
    await settle();
    const sent = live.posts.map((post) => post.input.data);
    expect(sent).toEqual(["x".repeat(8191), `😀${"y".repeat(10)}`]);
    expect(sent.join("")).toBe(paste);
    // no request ends on a first half or starts on a second
    expect(sent.some((part) => /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u.test(part))).toBe(false);
  });

  it("cuts a chunk at the size, one place earlier only before a pair", () => {
    expect(inputChunk("abcd", 4)).toBe("abcd");
    expect(inputChunk("abcdef", 4)).toBe("abcd");
    expect(inputChunk("abc😀d", 4)).toBe("abc");
    expect(inputChunk("ab😀cd", 4)).toBe("ab😀");
  });

  it("sends none of a viewer's own answers to the program's queries", () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    for (const reply of ["\x1b[12;40R", "\x1b[?62;22c", "\x1b[>0;276;0c", "\x1b[I", "\x1b[O", "\x1b]11;rgb:0000/0000/0000\x1b\\", "\x1b[?2004;2$y"])
      live.connection.send(reply);
    expect(live.posts).toEqual([]);
    expect(isAutomaticReply("\x1b[A")).toBe(false);
    expect(isAutomaticReply("q")).toBe(false);
  });

  it("stops typing when the host refuses, and takes the stream's reason when it comes in time", async () => {
    const live = view({ retryMs: 0, graceMs: 20 });
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.send("a");
    live.posts[0]!.reject(new RemoteRequestError("resized", { status: 409 }));
    await settle();
    live.connection.send("b");
    await settle();
    expect(live.posts).toHaveLength(1);
    live.frame("closed", { reason: "resized" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(live.ends).toEqual([{ kind: "closed", reason: "resized" }]);
    expect(live.stopped()).toBe(1);
  });

  it.each([
    [409, "input-refused"],
    [410, "exited"],
    [403, "access-removed"],
  ])("ends on a %s refusal with no word from the stream", async (status, reason) => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.send("a");
    live.posts[0]!.reject(new RemoteRequestError("no", { status }));
    await settle();
    expect(live.ends).toEqual([{ kind: "closed", reason }]);
  });

  it("ends on the program's exit, a dropped line, the host's close or a refused stream", () => {
    const exited = view();
    exited.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    exited.frame("exit", { exitCode: 3 });
    expect(exited.ends).toEqual([{ kind: "exited", exitCode: 3 }]);

    const lost = view();
    lost.frame("exit", { exitCode: 0, disconnected: true });
    expect(lost.ends).toEqual([{ kind: "dropped" }]);

    const closed = view();
    closed.frame("closed", { reason: "access-removed" });
    closed.end();
    expect(closed.ends).toEqual([{ kind: "closed", reason: "access-removed" }]);

    const refused = view();
    refused.end(new RemoteRequestError("Too many live terminal views are open", { status: 429 }));
    expect(refused.ends).toEqual([{ kind: "refused", status: 429, message: "Too many live terminal views are open" }]);

    const broken = view();
    broken.frame("hello", { attachId: 7 });
    expect(broken.ends).toEqual([{ kind: "dropped" }]);
    expect(broken.ready).toEqual([]);
  });

  it("closing from the phone says nothing and types nothing more", async () => {
    const live = view();
    live.frame("hello", { attachId: ATTACH, cols: 80, rows: 24 });
    live.connection.close();
    live.connection.send("a");
    await settle();
    expect(live.posts).toEqual([]);
    expect(live.ends).toEqual([]);
    expect(live.stopped()).toBe(1);
  });
});

const TOKEN = "t".repeat(43);
const storage: TokenStorage = { read: () => TOKEN, write: () => undefined, clear: () => undefined };

function clientWith(respond: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const instance = new RemoteClient({
    baseUrl: "https://mac.example.ts.net",
    storage,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, ...(init ? { init } : {}) });
      return respond(url, init);
    }) as typeof fetch,
  });
  return { instance, calls };
}

describe("RemoteClient live terminal requests", () => {
  it("reads the stream's frames and hears its end", async () => {
    const encoder = new TextEncoder();
    const { instance, calls } = clientWith(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: hello\ndata: {"attachId":"a","cols":80,"rows":24}\n\n: ping\n\n'));
              controller.enqueue(encoder.encode('event: output\ndata: {"d":"$ "}\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const frames: SseFrame[] = [];
    const ended = new Promise<RemoteRequestError | undefined>((resolve) =>
      instance.openTerminalStream("terminal-air", (frame) => frames.push(frame), resolve),
    );
    expect(await ended).toBeUndefined();
    expect(frames.map((frame) => frame.event)).toEqual(["hello", "output"]);
    expect(calls[0]!.url).toBe(`https://mac.example.ts.net${REMOTE_API.terminalStream("terminal-air")}`);
  });

  it("hands a refused stream's status and words to the view", async () => {
    const { instance } = clientWith(
      () => new Response(JSON.stringify({ error: { code: "conflict", message: "Open this terminal on the desktop first" } }), { status: 409 }),
    );
    const refusal = await new Promise<RemoteRequestError | undefined>((resolve) =>
      instance.openTerminalStream("terminal-air", () => {}, resolve),
    );
    expect(refusal).toMatchObject({ status: 409, code: "conflict", message: "Open this terminal on the desktop first" });
  });

  it("lets go of a stream that has heard nothing, not even a ping, for 45 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let aborted = false;
    const { instance } = clientWith((_url, init) => {
      init?.signal?.addEventListener("abort", () => (aborted = true));
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
    });
    const ends: Array<RemoteRequestError | undefined> = [];
    instance.openTerminalStream("terminal-air", () => {}, (refusal) => ends.push(refusal));
    await vi.advanceTimersByTimeAsync(44_000);
    expect(ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ends).toEqual([undefined]);
    expect(aborted).toBe(true);
  });

  it("posts typing as JSON to the terminal's input", async () => {
    const { instance, calls } = clientWith(() => new Response(JSON.stringify({ applied: true, seq: 1 }), { status: 200 }));
    expect(await instance.terminalInput("terminal-air", { attachId: ATTACH, seq: 1, data: "ls\r" })).toEqual({ applied: true, seq: 1 });
    expect(calls[0]!.url).toBe(`https://mac.example.ts.net${REMOTE_API.terminalInput("terminal-air")}`);
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ attachId: ATTACH, seq: 1, data: "ls\r" });
  });

  it("calls an input that got no answer uncertain, so the view does not send it again", async () => {
    const { instance } = clientWith(() => {
      throw new TypeError("network down");
    });
    await expect(instance.terminalInput("terminal-air", { attachId: ATTACH, seq: 1, data: "a" })).rejects.toMatchObject({ uncertain: true });
  });
});
