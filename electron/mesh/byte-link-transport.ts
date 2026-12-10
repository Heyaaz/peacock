import type { ByteLink } from "../doriterm/crypto/link.js";
import type { HcTransport } from "../herdr-core/connection.js";

/**
 * Adapts a Doriterm E2EE ByteLink (SecureLink) into Peacock's HcTransport so
 * Peacock's existing HcConnection speaks herdr-core's framed protocol over E2EE Relay.
 */
export function byteLinkToHcTransport(link: ByteLink): HcTransport {
  const queue: Uint8Array[] = [];
  let waiting: ((result: IteratorResult<Uint8Array>) => void) | undefined;
  let ended = false;
  let endError: Error | undefined;
  let resolveExited!: (value: unknown) => void;
  const exited = new Promise<unknown>((resolve) => {
    resolveExited = resolve;
  });

  const finish = (error: Error | undefined): void => {
    if (ended) return;
    ended = true;
    endError = error;
    const w = waiting;
    waiting = undefined;
    w?.({ value: undefined, done: true });
    resolveExited(error ?? 0);
  };

  const unsubData = link.onData((bytes) => {
    if (ended) return;
    const copy = bytes.slice();
    if (waiting) {
      const w = waiting;
      waiting = undefined;
      w({ value: copy, done: false });
    } else {
      queue.push(copy);
    }
  });

  const unsubClose = link.onClose((error) => {
    unsubData();
    unsubClose();
    finish(error);
  });

  const readable: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          const next = queue.shift();
          if (next !== undefined) return Promise.resolve({ value: next, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<Uint8Array>>((resolve) => {
            waiting = resolve;
          });
        },
        return(): Promise<IteratorResult<Uint8Array>> {
          finish(endError);
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };

  return {
    readable,
    write(bytes: Uint8Array): void {
      if (ended) return;
      try {
        link.send(bytes);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    },
    exited,
    kill(): void {
      unsubData();
      unsubClose();
      try {
        link.close();
      } catch {
        // already closed
      }
      finish(undefined);
    },
  };
}

/**
 * Bridges a local `hc connect` HcTransport to a Doriterm SecureLink (host-side passthrough).
 * Neither side decodes or re-frames hc bytes: raw bytes pass both ways until either side closes.
 */
export function bridgeSecureLinkToHcTransport(secure: ByteLink, hc: HcTransport): () => void {
  let closed = false;
  const closeBoth = (): void => {
    if (closed) return;
    closed = true;
    unsubData();
    unsubClose();
    try {
      secure.close();
    } catch {
      // ignore
    }
    try {
      hc.kill();
    } catch {
      // ignore
    }
  };

  const unsubData = secure.onData((bytes) => {
    if (closed) return;
    try {
      hc.write(bytes);
    } catch {
      closeBoth();
    }
  });

  const unsubClose = secure.onClose(() => {
    closeBoth();
  });

  void (async () => {
    try {
      for await (const chunk of hc.readable) {
        if (closed) break;
        secure.send(chunk);
      }
    } catch {
      // pipe or link ended
    } finally {
      closeBoth();
    }
  })();

  void hc.exited.finally(() => closeBoth());

  return closeBoth;
}
