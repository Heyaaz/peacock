import type {
  RemoteTerminalConnection,
  RemoteTerminalHandlers,
  RemoteTerminalViewEnd,
} from "../../shared/remote-protocol.js";
import type { RemoteClient, RemoteRequestError, SseFrame } from "./client";

/**
 * A phone's live view of another computer's terminal (mobile M4): the event stream it watches, and what it types.
 *
 * Typing goes one request at a time, in order: keys pressed while a request is out wait and go together in the
 * next one. Each request carries the next number of this attach, so the host types it once however often it
 * arrives. A request that gets no answer is never sent again: whether it ran is unknown, and the person is told
 * so. The next one tells the host where this side stands, and the host closes the view if something went missing.
 */

/** One request's text at most: well under the host's 64 KB body even when every character is escaped in JSON. */
const INPUT_CHUNK = 8 * 1024;

/**
 * The first request's worth of `pending`. A cut between the two halves of a surrogate pair (an emoji, a rare
 * Han character) would send each half on its own, which the host types as two broken characters, so the cut
 * moves one place earlier and the pair goes whole in the next request.
 */
export function inputChunk(pending: string, size = INPUT_CHUNK): string {
  if (pending.length <= size) return pending;
  const last = pending.charCodeAt(size - 1);
  return pending.slice(0, last >= 0xd800 && last <= 0xdbff ? size - 1 : size);
}
/** How long typing refused for going too fast waits before it is tried again (it was not typed). */
const BUSY_RETRY_MS = 300;
/**
 * How long a refused input waits for the stream's own word on why the view closed: the host writes that
 * before it answers the input, but the two travel on different requests and either may land first.
 */
const CLOSE_REASON_GRACE_MS = 1_000;

/**
 * Data that is only a viewer's own replies to the program's queries (cursor position, device attributes, focus,
 * colours, mode reports): the desktop's viewer answers those, so a phone sends none. The host drops them too.
 */
const REPLY_ONLY =
  // the sequences are made of control characters: that is what is being matched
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
  // the host refused an input: nothing more is typed while its reason is on the way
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
        // Not sent again, and the number stays used: if it did arrive, the next one follows it; if it did not,
        // the next one skips it and the host closes the view instead of typing out of order.
        handlers.onUncertain?.();
      } else if (error.status === 429) {
        // refused before typing: it goes again, as the same number, after a moment
        seq -= 1;
        pending = data + pending;
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      } else {
        // the host said no (the view closed, the terminal changed size or ended, access went): nothing was typed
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
