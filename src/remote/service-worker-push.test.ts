// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";


const SOURCE = readFileSync("web/sw.js", "utf8");
const ORIGIN = "https://mac.tailnet-abcd.ts.net";

interface WorkerEvent {
  waitUntil(promise: Promise<unknown>): void;
  [key: string]: unknown;
}

function worker(options: { windows?: Array<{ url: string; focus: () => Promise<unknown>; postMessage: (message: unknown) => void }> } = {}) {
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  const stores = new Map<string, Map<string, Response>>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const opened: string[] = [];
  const fetch = vi.fn(async () => new Response("unexpected"));
  const cacheFor = (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    return {
      match: async (key: string) => store!.get(key)?.clone(),
      put: async (key: string, response: Response) => {
        store!.set(key, response);
      },
      addAll: async () => undefined,
    };
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: WorkerEvent) => void) => handlers.set(type, handler),
    skipWaiting: async () => undefined,
    registration: {
      showNotification: async (title: string, notificationOptions: Record<string, unknown>) => {
        shown.push({ title, options: notificationOptions });
      },
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => options.windows ?? [],
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
  };
  const caches = {
    open: async (name: string) => cacheFor(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async () => undefined,
  };
  runInNewContext(SOURCE, { self, caches, fetch, Response, URL });
  const dispatch = async (type: string, fields: Record<string, unknown>): Promise<void> => {
    const pending: Array<Promise<unknown>> = [];
    handlers.get(type)!({ ...fields, waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
  };
  const push = (payload: unknown) =>
    dispatch("push", {
      data: {
        json: () => {
          if (typeof payload === "string") return JSON.parse(payload);
          return payload;
        },
      },
    });
  return { dispatch, push, shown, opened, fetch, stores };
}

describe("service worker push", () => {
  it("shows the fixed sentence for the kind and keeps the session for the tap", async () => {
    const sw = worker();
    await sw.push({ kind: "completed", sessionId: "s-1" });
    expect(sw.shown).toEqual([
      {
        title: "응답이 끝났습니다",
        options: expect.objectContaining({ body: "눌러서 세션을 엽니다.", tag: "themis:s-1", data: { sessionId: "s-1" } }),
      },
    ]);
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it("still shows a notice for a push it cannot read", async () => {
    const sw = worker();
    await sw.push("{not json");
    await sw.push({ kind: "delete-everything", sessionId: "s-1" });
    await sw.push({ kind: "completed", sessionId: "../../etc" });
    expect(sw.shown.map((notice) => notice.title)).toEqual(["새 활동이 있습니다", "새 활동이 있습니다", "새 활동이 있습니다"]);
    expect(sw.shown[2]!.options.data).toEqual({});
  });

  it("speaks the language the app handed it, and ignores a malformed hand-over", async () => {
    const sw = worker();
    const text = {
      permission: { title: "Approval required", body: "Tap to open the session." },
      completed: { title: "Response finished", body: "Tap to open the session." },
      failed: { title: "Stopped with an error", body: "Tap to open the session." },
      activity: { title: "New activity", body: "Tap to open Themis." },
    };
    await sw.dispatch("message", { data: { type: "themis:push-text", text: { permission: { title: 1 } } } });
    await sw.push({ kind: "permission", sessionId: "s-1" });
    await sw.dispatch("message", { data: { type: "themis:push-text", text } });
    await sw.push({ kind: "permission", sessionId: "s-1" });
    expect(sw.shown.map((notice) => notice.title)).toEqual(["승인이 필요합니다", "Approval required"]);
  });

  it("still finds the sentences a worker from before the rename stored", async () => {
    const sw = worker();
    const entry = { title: "Approval required", body: "" };
    const text = { permission: entry, completed: entry, failed: entry, activity: entry };
    sw.stores.set("gajae-remote-push-text", new Map([["/__peacock/push-text", new Response(JSON.stringify(text))]]));
    await sw.push({ kind: "permission", sessionId: "s-1" });
    expect(sw.shown.at(-1)?.title).toBe("Approval required");
  });

  it("keeps the handed-over sentences when a new worker activates", async () => {
    const sw = worker();
    await sw.dispatch("message", {
      data: {
        type: "themis:push-text",
        text: {
          permission: { title: "A", body: "" },
          completed: { title: "B", body: "" },
          failed: { title: "C", body: "" },
          activity: { title: "D", body: "" },
        },
      },
    });
    await sw.dispatch("activate", {});
    await sw.push({ kind: "failed", sessionId: "s-1" });
    expect(sw.shown.at(-1)?.title).toBe("C");
  });
});

describe("service worker notification tap", () => {
  it("focuses an open window and names the session to it", async () => {
    const posted: unknown[] = [];
    const focus = vi.fn(async () => undefined);
    const sw = worker({ windows: [{ url: `${ORIGIN}/`, focus, postMessage: (message) => posted.push(message) }] });
    const close = vi.fn();
    await sw.dispatch("notificationclick", { notification: { data: { sessionId: "s-9" }, close } });
    expect(close).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
    expect(posted).toEqual([
      { type: "themis:open-session", sessionId: "s-9" },
      { type: "peacock:open-session", sessionId: "s-9" },
    ]);
    expect(sw.opened).toEqual([]);
  });

  it("starts the app on the session when no window is open", async () => {
    const sw = worker();
    await sw.dispatch("notificationclick", { notification: { data: { sessionId: "s-9" }, close: () => undefined } });
    expect(sw.opened).toEqual([`${ORIGIN}/#session=s-9`]);
  });

  it("opens the app without a session for a notice that had none", async () => {
    const sw = worker();
    await sw.dispatch("notificationclick", { notification: { data: { sessionId: "javascript:alert(1)" }, close: () => undefined } });
    expect(sw.opened).toEqual([`${ORIGIN}/`]);
  });
});
