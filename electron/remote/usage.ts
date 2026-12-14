import type { ModelUsageReport } from "../../shared/model-usage.js";
import type { RemoteOperationsHost } from "./operations.js";


export const REMOTE_USAGE_TTL_MS = 30_000;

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
