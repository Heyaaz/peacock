import type {
  RemoteTerminalConnection,
  RemoteTerminalHandlers,
  RemoteTerminalViewEnd,
} from "../../shared/remote-protocol.js";
import type { RemoteClient, RemoteRequestError, SseFrame } from "./client";


const INPUT_CHUNK = 8 * 1024;

export function inputChunk(pending: string, size = INPUT_CHUNK): string {
  if (pending.length <= size) return pending;
  const last = pending.charCodeAt(size - 1);
  return pending.slice(0, last >= 0xd800 && last <= 0xdbff ? size - 1 : size);
}
const BUSY_RETRY_MS = 300;
const CLOSE_REASON_GRACE_MS = 1_000;

const REPLY_ONLY =
  // eslint-disable-next-line no-control-regex
  /^(?:\x1b\[\d+;\d+R|\x1b\[[?>=][\d;]*c|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b\[\??[\d;]*\$y|\x1b\[\d+(?:;\d+){1,2}t)+$/u;

export function isAutomaticReply(data: string): boolean {
  return REPLY_ONLY.test(data);
}

type TerminalClient = Pick<RemoteClient, "openTerminalStream" | "terminalInput">;

export function openRemoteTerminal(
  client: TerminalClient,
  sessionId: string,
  handlers: RemoteTerminalHandlers,
  options: { retryMs?: number; graceMs?: number } = {},
): RemoteTerminalConnection {
  let attachId: string | undefined;
  let seq = 0;
  let pending = "";
  let sending = false;
  let ended = false;
  let refused = false;
  const retryMs = options.retryMs ?? BUSY_RETRY_MS;
  const graceMs = options.graceMs ?? CLOSE_REASON_GRACE_MS;

  const end = (value: RemoteTerminalViewEnd): void => {
    if (ended) return;
    ended = true;
    pending = "";
    stop();
    handlers.onEnd(value);
  };

  const stop = client.openTerminalStream(
    sessionId,
    (frame: SseFrame) => {
      const data = (frame.data ?? {}) as Record<string, unknown>;
      if (frame.event === "hello") {
        if (typeof data.attachId !== "string" || typeof data.cols !== "number" || typeof data.rows !== "number") {
          end({ kind: "dropped" });
          return;
        }
        attachId = data.attachId;
        handlers.onReady({ cols: data.cols, rows: data.rows });
        void pump();
      } else if (frame.event === "output") {
        if (typeof data.d === "string") handlers.onOutput(data.d);
      } else if (frame.event === "exit") {
        end(data.disconnected === true ? { kind: "dropped" } : { kind: "exited", exitCode: typeof data.exitCode === "number" ? data.exitCode : 0 });
      } else if (frame.event === "closed") {
        end({ kind: "closed", reason: typeof data.reason === "string" ? data.reason : "closed" });
      }
    },
    (refusal?: RemoteRequestError) =>
      end(refusal ? { kind: "refused", ...(refusal.status !== undefined ? { status: refusal.status } : {}), message: refusal.message } : { kind: "dropped" }),
  );

  const pump = async (): Promise<void> => {
    if (sending || ended || refused || attachId === undefined || !pending) return;
    sending = true;
    const data = inputChunk(pending);
    pending = pending.slice(data.length);
    seq += 1;
    const sent = seq;
    try {
      await client.terminalInput(sessionId, { attachId, seq: sent, data });
    } catch (raw) {
      const error = raw as Partial<RemoteRequestError>;
      if (error.uncertain) {
        handlers.onUncertain?.();
      } else if (error.status === 429) {
        seq -= 1;
        pending = data + pending;
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      } else {
        refused = true;
        pending = "";
        const reason = error.status === 410 ? "exited" : error.status === 403 ? "access-removed" : "input-refused";
        setTimeout(() => end({ kind: "closed", reason }), graceMs);
      }
    } finally {
      sending = false;
    }
    void pump();
  };

  return {
    send(data: string) {
      if (ended || refused || !data || isAutomaticReply(data)) return;
      pending += data;
      void pump();
    },
    close() {
      if (ended) return;
      ended = true;
      pending = "";
      stop();
    },
  };
}
