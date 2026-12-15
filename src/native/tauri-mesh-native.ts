import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { sha256 } from "@noble/hashes/sha2.js";
import type { HcTransport } from "../../electron/herdr-core/connection.js";
import type { RemoteFileContentResult, RemoteFileListResult } from "../../shared/mesh-ipc";

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function fingerprintOf(noiseStaticPub: Uint8Array): string {
  const digest = sha256(noiseStaticPub).subarray(0, 20);
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return Array.from({ length: 10 }, (_, index) => hex.slice(index * 4, index * 4 + 4)).join(" ");
}

interface MeshWsEventPayload {
  socketId?: string;
  kind?: string;
  binary?: boolean;
  data?: string;
  code?: number;
  reason?: string;
}

interface NativeEvent {
  type: string;
  data?: unknown;
  code?: number;
  reason?: string;
  error?: unknown;
}

type NativeListener = (event: NativeEvent) => void;

const meshSockets = new Map<string, NativeRelaySocket>();
let socketListenerPromise: Promise<void> | undefined;
let socketSequence = 0;

function ensureSocketListener(): Promise<void> {
  if (!socketListenerPromise) {
    socketListenerPromise = listen<MeshWsEventPayload>("native:mesh-ws", (event) => {
      const payload = event.payload;
      const socket = payload?.socketId ? meshSockets.get(payload.socketId) : undefined;
      if (socket) socket.handleEvent(payload);
    }).then(() => undefined);
  }
  return socketListenerPromise;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

class NativeRelaySocket {
  readyState = 0;
  binaryType: "blob" | "arraybuffer" = "arraybuffer";
  private readonly id: string;
  private readonly url: string;
  private readonly listeners = new Map<string, Set<NativeListener>>();
  private readonly pending: Array<{ type: string; event: NativeEvent }> = [];
  private sendChain: Promise<void> = Promise.resolve();
  private closeRequest: { code: number; reason: string } | undefined;

  constructor(url: string) {
    this.url = url;
    this.id = `ws-${++socketSequence}-${Math.random().toString(36).slice(2, 10)}`;
    meshSockets.set(this.id, this);
    void this.connect();
  }

  addEventListener(type: string, listener: NativeListener, options?: AddEventListenerOptions | boolean): void {
    const once = typeof options === "object" && options?.once === true;
    const wrapped: NativeListener = (event) => {
      if (once) this.removeEventListener(type, wrapped);
      listener(event);
    };
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(wrapped);
  }

  removeEventListener(type: string, listener: NativeListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.readyState === 0) throw new Error("relay socket is still connecting");
    if (this.readyState !== 1) throw new Error("relay socket is closed");
    let payload: string;
    let binary: boolean;
    if (typeof data === "string") {
      payload = data;
      binary = false;
    } else if (data instanceof ArrayBuffer) {
      payload = bytesToBase64(new Uint8Array(data));
      binary = true;
    } else if (ArrayBuffer.isView(data)) {
      payload = bytesToBase64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      binary = true;
    } else {
      throw new Error("relay socket does not support Blob frames");
    }
    this.enqueue(async () => {
      if (this.readyState === 3) return;
      await invoke("native_mesh_ws_send", { socketId: this.id, data: payload, binary });
    });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    if (this.readyState === 2) return;
    if (this.readyState === 0) {
      this.readyState = 2;
      this.closeRequest = { code, reason };
      return;
    }
    this.readyState = 2;
    this.enqueue(async () => {
      try {
        await invoke("native_mesh_ws_close", { socketId: this.id, code, reason });
      } catch (error) {
        this.fail(error);
      }
    });
  }

  handleEvent(payload: MeshWsEventPayload): void {
    if (payload.kind === "message") {
      if (payload.binary) {
        this.dispatch("message", {
          type: "message",
          data: arrayBufferOf(base64ToBytes(payload.data ?? "")),
        });
      } else {
        this.dispatch("message", { type: "message", data: payload.data ?? "" });
      }
      return;
    }
    if (payload.kind === "close") {
      this.readyState = 3;
      this.pending.length = 0;
      this.emit("close", { type: "close", code: payload.code ?? 1000, reason: payload.reason ?? "" });
      meshSockets.delete(this.id);
      return;
    }
    if (payload.kind === "error") {
      this.emit("error", {
        type: "error",
        error: new Error(payload.data ?? payload.reason ?? "relay socket error"),
      });
    }
  }

  private async connect(): Promise<void> {
    try {
      await ensureSocketListener();
      await invoke("native_mesh_ws_open", { socketId: this.id, url: this.url });
      if (this.readyState === 2 && this.closeRequest) {
        const request = this.closeRequest;
        this.closeRequest = undefined;
        await invoke("native_mesh_ws_close", {
          socketId: this.id,
          code: request.code,
          reason: request.reason,
        });
        return;
      }
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit("open", { type: "open" });
      const queued = this.pending.splice(0);
      for (const item of queued) this.emit(item.type, item.event);
    } catch (error) {
      this.fail(error);
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.sendChain = this.sendChain.then(task).catch((error) => this.fail(error));
  }

  private fail(error: unknown): void {
    if (this.readyState === 3) {
      meshSockets.delete(this.id);
      return;
    }
    this.readyState = 3;
    this.pending.length = 0;
    this.emit("error", { type: "error", error });
    this.emit("close", { type: "close", code: 1006, reason: errorText(error) });
    meshSockets.delete(this.id);
  }

  private dispatch(type: string, event: NativeEvent): void {
    if (this.readyState === 0) {
      this.pending.push({ type, event });
      return;
    }
    this.emit(type, event);
  }

  private emit(type: string, event: NativeEvent): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      try {
        listener(event);
      } catch {
      }
    }
  }
}

export function nativeCreateSocket(url: string): WebSocket {
  return new NativeRelaySocket(url) as unknown as WebSocket;
}

interface HttpResponsePayload {
  status?: number;
  body?: string;
}

export async function nativeFetch(
  url: string,
  init?: { readonly signal?: AbortSignal | undefined },
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const task = invoke<HttpResponsePayload>("native_mesh_http_get", { url });
  const response = signal
    ? await new Promise<HttpResponsePayload>((resolve, reject) => {
        const onAbort = (): void => reject(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        task.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      })
    : await task;
  const status = typeof response.status === "number" ? response.status : 502;
  return new Response(typeof response.body === "string" ? response.body : "", {
    status: status >= 200 && status <= 599 ? status : 502,
  });
}

export async function nativeHostInfo(): Promise<{ hostname: string; platform: string }> {
  try {
    const info = await invoke<{ hostname?: string; platform?: string }>("native_mesh_host_info");
    return {
      hostname: typeof info?.hostname === "string" ? info.hostname : "",
      platform: typeof info?.platform === "string" ? info.platform : "posix",
    };
  } catch {
    return { hostname: "", platform: "posix" };
  }
}

export async function nativeListFiles(directory?: string): Promise<RemoteFileListResult> {
  const value = await invoke<RemoteFileListResult>("native_mesh_list_files", {
    directory: directory ?? null,
  });
  if (!value || typeof value !== "object" || !Array.isArray(value.entries)) {
    throw new Error("Native file listing returned an invalid result");
  }
  return value;
}

export async function nativeReadFile(filePath: string): Promise<RemoteFileContentResult> {
  const value = await invoke<RemoteFileContentResult>("native_mesh_read_file", { filePath });
  if (!value || typeof value !== "object" || typeof value.kind !== "string") {
    throw new Error("Native file read returned an invalid result");
  }
  return value;
}

interface MeshHcEventPayload {
  processId?: string;
  kind?: string;
  data?: string;
  code?: number | null;
}

let hcProcessSequence = 0;

export function createNativeHcTransport(program: string): HcTransport {
  const processId = `hc-${++hcProcessSequence}-${Math.random().toString(36).slice(2, 10)}`;
  const queue: Uint8Array[] = [];
  let ended = false;
  let resolveExited: (value: unknown) => void = () => undefined;
  let rejectExited: (error: Error) => void = () => undefined;
  let exitSettled = false;
  let listener: (() => void) | undefined;
  const wake: Array<() => void> = [];
  const exited = new Promise<unknown>((resolve, reject) => {
    resolveExited = (value) => {
      if (exitSettled) return;
      exitSettled = true;
      resolve(value);
    };
    rejectExited = (error) => {
      if (exitSettled) return;
      exitSettled = true;
      reject(error);
    };
  });
  const notify = (): void => {
    const pending = wake.splice(0);
    for (const resume of pending) resume();
  };
  const finish = (error?: unknown): void => {
    if (ended) return;
    ended = true;
    notify();
    if (error instanceof Error) rejectExited(error);
    else resolveExited(error);
    listener?.();
    listener = undefined;
  };
  const ready = listen<MeshHcEventPayload>("native:mesh-hc", (event) => {
    const payload = event.payload;
    if (payload?.processId !== processId) return;
    if (payload.kind === "data" && typeof payload.data === "string") {
      queue.push(base64ToBytes(payload.data));
      notify();
      return;
    }
    if (payload.kind === "exit") {
      finish(typeof payload.code === "number" ? payload.code : undefined);
    }
  }).then((unlisten) => {
    listener = unlisten;
    if (ended) unlisten();
  });
  const opening = ready
    .then(() => invoke("native_mesh_hc_open", { processId, program }))
    .then(() => undefined)
    .catch((error) => {
      finish(error);
      throw error;
    });
  void opening.catch(() => undefined);
  const write = (bytes: Uint8Array): void => {
    if (ended) return;
    void opening
      .then(() => invoke("native_mesh_hc_write", { processId, data: bytesToBase64(bytes) }))
      .catch((error) => finish(error));
  };
  const kill = (): void => {
    finish(undefined);
    void opening
      .then(() => invoke("native_mesh_hc_kill", { processId }))
      .catch(() => undefined);
    listener?.();
    listener = undefined;
  };
  const readable: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          while (true) {
            const chunk = queue.shift();
            if (chunk) return { value: chunk, done: false };
            if (ended) return { value: undefined, done: true };
            await new Promise<void>((resolve) => wake.push(resolve));
          }
        },
      };
    },
  };
  return { readable, write, exited, kill };
}

export interface NativeForwardInfo {
  localUrl: string;
  localPort: number;
}

export interface MeshForwardRequestPayload {
  forwardId?: string;
  requestId?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  bodyB64?: string;
  port?: number;
}

export async function startNativeForward(forwardId: string, remotePort: number): Promise<NativeForwardInfo> {
  const value = await invoke<NativeForwardInfo>("native_mesh_forward_start", {
    forwardId,
    remotePort,
  });
  if (!value || typeof value.localUrl !== "string" || typeof value.localPort !== "number") {
    throw new Error("Native port forward returned an invalid result");
  }
  return value;
}

export async function replyNativeForward(
  requestId: string,
  status: number,
  headers: Record<string, string | string[]>,
  body: Uint8Array,
): Promise<void> {
  await invoke("native_mesh_forward_reply", {
    requestId,
    status,
    headers,
    bodyB64: bytesToBase64(body),
  });
}

export async function stopNativeForward(forwardId: string): Promise<void> {
  await invoke("native_mesh_forward_stop", { forwardId }).catch(() => undefined);
}

export function listenMeshForwardRequests(
  handler: (payload: MeshForwardRequestPayload) => void,
): Promise<() => void> {
  return listen<MeshForwardRequestPayload>("native:mesh-forward", (event) => handler(event.payload));
}
