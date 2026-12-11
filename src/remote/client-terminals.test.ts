import { describe, expect, it } from "vitest";
import { REMOTE_API } from "../../shared/remote-protocol";
import { RemoteClient, type TokenStorage } from "./client";

/** The phone's side of another computer's terminals (mobile M3). */

const TOKEN = "t".repeat(43);

const storage: TokenStorage = { read: () => TOKEN, write: () => undefined, clear: () => undefined };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function client(respond: (url: string) => Response | Promise<Response>, extra: Partial<ConstructorParameters<typeof RemoteClient>[0]> = {}) {
  const urls: string[] = [];
  const instance = new RemoteClient({
    baseUrl: "https://mac.example.ts.net",
    storage,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      return respond(url);
    }) as typeof fetch,
    ...extra,
  });
  return { instance, urls };
}

describe("remote client terminals", () => {
  it("lists the terminals the host offers this device", async () => {
    const { instance, urls } = client(() => json(200, { sessions: [{ id: "terminal-a", title: "Air" }] }));
    expect(await instance.terminals()).toEqual([{ id: "terminal-a", title: "Air" }]);
    expect(urls).toEqual([`https://mac.example.ts.net${REMOTE_API.terminals}`]);
  });

  it.each([403, 404])("reads a %s as no terminals: no access, or a host from before them", async (status) => {
    const { instance } = client(() => json(status, { error: { code: "forbidden", message: "no" } }));
    expect(await instance.terminals()).toEqual([]);
  });

  it("does not know when the host cannot be asked, so a caller keeps what it had", async () => {
    const { instance } = client(() => {
      throw new TypeError("network down");
    });
    expect(await instance.terminals()).toBeUndefined();
  });

  it("reads one screen with the history asked for", async () => {
    const screen = { text: "$ ", complete: true, at: new Date(0).toISOString() };
    const { instance, urls } = client(() => json(200, { screen }));
    expect(await instance.terminalScreen("terminal-a", 200)).toEqual(screen);
    expect(urls[0]).toBe(`https://mac.example.ts.net${REMOTE_API.terminalScreen("terminal-a")}?lines=200`);
  });

  it("carries the host's status on a refused screen read, which the pane turns into words", async () => {
    const { instance } = client(() => json(409, { error: { code: "conflict", message: "Open this terminal on the desktop first" } }));
    await expect(instance.terminalScreen("terminal-a")).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("hears the content-free terminals frame on the event stream", async () => {
    let heard = 0;
    const encoder = new TextEncoder();
    const { instance } = client(
      (url) => {
        if (url.endsWith(REMOTE_API.state))
          return json(200, {
            connection: { state: "connected" },
            sessions: [],
            device: { id: "d", name: "iPhone", permission: "control" },
            server: { version: "1", time: "", workspace: "", protocol: 1 },
          });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: terminals\ndata: {"changed":true}\n\n'));
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
      { onTerminalsChanged: () => (heard += 1) },
    );
    instance.startRealtime();
    for (let waited = 0; waited < 1000 && heard === 0; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
    instance.dispose();
    expect(heard).toBe(1);
  });
});
