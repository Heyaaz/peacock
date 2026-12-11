import type { ModelUsageReport } from "../../shared/model-usage.js";
import type { RemoteOperationsHost } from "./operations.js";

/**
 * What each subscription has left, as a paired device reads it.
 *
 * The desktop reads the providers' traces itself; a phone only asks the host for the
 * result. Two things sit between the two: a short cache, so a phone polling every
 * minute does not make the host read the same files again for each device, and a
 * redaction, so nothing that names the person reaches a device that was only meant to look.
 */

/**
 * How long one reading answers every device. The desktop's own window reads once a
 * minute; the numbers move at the pace of a session, so half of that is plenty fresh.
 */
export const REMOTE_USAGE_TTL_MS = 30_000;

/**
 * Reads at most once per `ttlMs`, however many devices ask, and lets the devices that ask
 * while a read is under way wait for it instead of starting their own (the Antigravity
 * CLI alone takes up to 25 seconds). A failed read is not kept, so the next ask tries again.
 *
 * The cache holds the report as read, with the account names in it: only
 * `redactModelUsageForRemote` makes it fit to send.
 */
export function cachedModelUsage(
  read: () => Promise<ModelUsageReport>,
  options: { ttlMs?: number; now?: () => number } = {},
): () => Promise<ModelUsageReport> {
  const ttlMs = options.ttlMs ?? REMOTE_USAGE_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { at: number; report: ModelUsageReport } | undefined;
  let running: Promise<ModelUsageReport> | undefined;
  return () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.report);
    if (running) return running;
    // a read that throws before it returns a promise is a failed read like any other
    const run: Promise<ModelUsageReport> = new Promise<ModelUsageReport>((resolve) => resolve(read()))
      .then((report) => {
        cached = { at: now(), report };
        return report;
      })
      .finally(() => {
        if (running === run) running = undefined;
      });
    running = run;
    return run;
  };
}

/**
 * The report without the names of the accounts it covers.
 *
 * Claude Code's rows are labelled by the signed-in account, which is an e-mail address.
 * The desktop shows it to its own owner; a device that may only view must not receive
 * it, and a leaked address cannot be taken back. An account row keeps its windows and its
 * "in use" mark and is told apart from the others by its place in the list, which is all
 * the card needs a name for. The same goes for any provider that meters by account, so a
 * second one added later is covered without anyone remembering to ask.
 */
export function redactModelUsageForRemote(report: ModelUsageReport): ModelUsageReport {
  return {
    ...report,
    sources: report.sources.map((source) =>
      source.id === "claude" || source.rowKind === "account"
        ? { ...source, rows: source.rows.map((row, index) => ({ ...row, label: `#${index + 1}` })) }
        : source,
    ),
  };
}

/**
 * The host a remote server drives, with the reading of the providers' limits added.
 *
 * The router that is the host knows nothing about model usage, and the optional method is
 * the only thing this adds. A Proxy keeps every other method on the router itself (bound to
 * it), where copying the router's methods onto a new object would lose its state.
 */
export function withModelUsage(
  host: RemoteOperationsHost,
  readModelUsage: () => Promise<ModelUsageReport>,
): RemoteOperationsHost {
  return new Proxy(host, {
    get(target, property) {
      if (property === "readModelUsage") return readModelUsage;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
