import { PING, PONG, sendableCloseCode } from "./wire/index.js";

export type CreateSocket = (url: string) => WebSocket;

type Env = Readonly<Record<string, string | undefined>>;

const read = (env: Env, name: string): string | undefined => {
  const value = env[name] ?? env[name.toLowerCase()];
  return value === undefined || value === "" ? undefined : value;
};

function exempt(url: URL, env: Env): boolean {
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  return (read(env, "NO_PROXY") ?? "").split(",").some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (entry === "") return false;
    if (entry === "*") return true;
    const [host = "", entryPort] = entry.split(":");
    if (entryPort !== undefined && entryPort !== port) return false;
    const bare = host.replace(/^\./, "");
    return url.hostname === bare || url.hostname.endsWith(`.${bare}`);
  });
}

export function proxyFor(socketUrl: string, env: Env): string | undefined {
  const url = new URL(socketUrl);
  if (exempt(url, env)) return undefined;
  const names = url.protocol === "wss:" ? ["WSS_PROXY", "HTTPS_PROXY"] : ["WS_PROXY", "HTTP_PROXY"];
  return [...names, "ALL_PROXY"].map((name) => read(env, name)).find((value) => value !== undefined);
}

export function createRelaySocket(_env: Env | undefined): CreateSocket {
  return (url) => new WebSocket(url);
}

export const defaultCreateSocket: CreateSocket = createRelaySocket(
  (globalThis as { process?: { env?: NodeJS.ProcessEnv } }).process?.env,
);

const OPEN = 1;

export function isOpen(ws: WebSocket): boolean {
  return ws.readyState === OPEN;
}

export function closeSocket(ws: WebSocket, code: number, reason: string): void {
  ws.close(sendableCloseCode(code), reason);
}

export function relaySocketUrl(relayUrl: string, path: string): string {
  if (!URL.canParse(relayUrl)) throw new Error(`relay URL must be http(s) or ws(s): ${relayUrl}`);
  const url = new URL(path, relayUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && url.protocol !== "ws:")
    throw new Error(`relay URL must be http(s) or ws(s): ${relayUrl}`);
  return url.toString();
}

export function roomRoundTrip(ws: WebSocket, timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    const start = performance.now();
    const done = (ms: number): void => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      resolve(ms);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.data === PONG) done(performance.now() - start);
    };
    const onClose = (): void => done(Number.POSITIVE_INFINITY);
    const timer = setTimeout(onClose, timeoutMs);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    if (isOpen(ws)) ws.send(PING);
    else onClose();
  });
}
