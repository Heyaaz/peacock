import type {
  ModelUsageRow,
  ModelUsageWindow,
} from "./model-usage.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function remaining(usedPercent: number): number {
  const left = Math.max(0, Math.min(100, 100 - usedPercent));
  return Math.round(left * 10) / 10;
}

function isoFromSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isoFromText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1970) return undefined;
  return date.toISOString();
}

function kindOfMinutes(minutes: number): ModelUsageWindow["kind"] {
  if (minutes > 0 && minutes <= 360) return "five_hour";
  if (minutes >= 1440) return "weekly";
  return "scoped";
}

function windowOf(
  kind: ModelUsageWindow["kind"],
  usedPercent: unknown,
  resetsAt: string | undefined,
  label?: string,
): ModelUsageWindow | undefined {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return undefined;
  return {
    kind,
    ...(label ? { label } : {}),
    remainingPercent: remaining(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

export function parseCodexRollout(
  lines: readonly string[],
): { limit: string; windows: ModelUsageWindow[]; recordedAt?: string } | undefined {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line || !line.includes("rate_limits")) continue;
    let row: Record<string, unknown> | undefined;
    try {
      row = record(JSON.parse(line));
    } catch {
      continue;
    }
    const limits = record(record(row?.["payload"])?.["rate_limits"]);
    if (!limits) continue;
    const windows: ModelUsageWindow[] = [];
    for (const key of ["primary", "secondary"]) {
      const window = record(limits[key]);
      if (!window) continue;
      const minutes = typeof window["window_minutes"] === "number" ? window["window_minutes"] : 0;
      const built = windowOf(
        kindOfMinutes(minutes),
        window["used_percent"],
        isoFromSeconds(window["resets_at"]),
      );
      if (built) windows.push(built);
    }
    if (windows.length === 0) continue;
    const limitName = limits["limit_name"];
    return {
      limit: typeof limitName === "string" && limitName ? limitName : "Codex",
      windows,
      ...(typeof row?.["timestamp"] === "string" ? { recordedAt: row["timestamp"] } : {}),
    };
  }
  return undefined;
}

export function parseClaudeUsage(
  lines: readonly string[],
  signedInAs?: string,
): { rows: ModelUsageRow[]; recordedAt?: string } | undefined {
  const byAccount = new Map<string, { row: ModelUsageRow; recordedAt?: string }>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry) continue;
    const account = typeof entry["account"] === "string" ? entry["account"] : "";
    const email = typeof entry["email"] === "string" ? entry["email"] : "";
    if (!account && !email) continue;
    const windows: ModelUsageWindow[] = [];
    for (const [key, kind] of [["five_hour", "five_hour"], ["seven_day", "weekly"]] as const) {
      const window = record(entry[key]);
      const built = windowOf(kind, window?.["pct"], isoFromText(window?.["resets_at"]));
      if (built) windows.push(built);
    }
    if (Array.isArray(entry["scoped"])) {
      for (const scoped of entry["scoped"]) {
        const model = record(scoped);
        const name = typeof model?.["name"] === "string" ? model["name"] : "";
        if (!name) continue;
        const built = windowOf("scoped", model?.["pct"], isoFromText(model?.["resets_at"]), name);
        if (built) windows.push(built);
      }
    }
    if (windows.length === 0) continue;
    const label = email || account;
    byAccount.set(label, {
      row: { label, windows, ...(signedInAs === label ? { active: true } : {}) },
      ...(typeof entry["ts"] === "string" ? { recordedAt: entry["ts"] } : {}),
    });
  }
  if (byAccount.size === 0) return undefined;
  const rows = [...byAccount.values()];
  const recordedAt = rows
    .map((entry) => entry.recordedAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  return { rows: rows.map((entry) => entry.row), ...(recordedAt ? { recordedAt } : {}) };
}

export function parseAntigravityUsage(text: string): ModelUsageRow[] {
  const rows: ModelUsageRow[] = [];
  const byLabel = new Map<string, ModelUsageRow>();
  for (const line of text.split("\n")) {
    const columns = line.split("\t").map((column) => column.trim());
    if (columns.length < 3) continue;
    const [group, name, percent] = columns;
    if (!group || !name || !percent?.endsWith("%")) continue;
    const used = Number.parseFloat(percent.slice(0, -1));
    if (!Number.isFinite(used)) continue;
    const kind = /five/i.test(name) ? "five_hour" : /week|day/i.test(name) ? "weekly" : "scoped";
    const built = windowOf(kind, 100 - used, isoFromText(columns[3]), kind === "scoped" ? name : undefined);
    if (!built) continue;
    let row = byLabel.get(group);
    if (!row) {
      row = { label: group, windows: [] };
      byLabel.set(group, row);
      rows.push(row);
    }
    row.windows.push(built);
  }
  return rows;
}

function isoFromMillis(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function usedPercentOf(amount: Record<string, unknown> | undefined): number | undefined {
  if (!amount) return undefined;
  const number = (key: string) =>
    typeof amount[key] === "number" && Number.isFinite(amount[key]) ? (amount[key] as number) : undefined;
  const fraction = number("usedFraction");
  if (fraction !== undefined) return fraction * 100;
  const used = number("used");
  const limit = number("limit");
  if (used !== undefined && limit !== undefined && limit > 0) return (used / limit) * 100;
  if (amount["unit"] === "percent" && used !== undefined) return used;
  const left = number("remainingFraction");
  return left !== undefined ? Math.max(0, 1 - left) * 100 : undefined;
}

export interface OmpUsageProvider {
  rows: ModelUsageRow[];
  recordedAt?: string;
}

export function parseOmpUsage(text: string): Map<string, OmpUsageProvider> {
  const providers = new Map<string, OmpUsageProvider>();
  const start = text.indexOf("{");
  if (start < 0) return providers;
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(text.slice(start)));
  } catch {
    return providers;
  }
  const reports = Array.isArray(parsed?.["reports"]) ? parsed["reports"] : [];
  for (const raw of reports) {
    const report = record(raw);
    const provider = typeof report?.["provider"] === "string" ? report["provider"] : "";
    if (!report || !provider) continue;
    const windows: ModelUsageWindow[] = [];
    for (const rawLimit of Array.isArray(report["limits"]) ? report["limits"] : []) {
      const limit = record(rawLimit);
      const scope = record(limit?.["scope"]);
      const window = record(limit?.["window"]);
      const durationMs = typeof window?.["durationMs"] === "number" ? window["durationMs"] : 0;
      const extra = Boolean(scope?.["tier"] || scope?.["modelId"]);
      const kind = extra ? "scoped" : kindOfMinutes(durationMs / 60_000);
      const label = typeof limit?.["label"] === "string" ? limit["label"] : undefined;
      const built = windowOf(
        kind,
        usedPercentOf(record(limit?.["amount"])),
        isoFromMillis(window?.["resetsAt"]),
        kind === "scoped" ? label : undefined,
      );
      if (built) windows.push(built);
    }
    if (windows.length === 0) continue;
    const metadata = record(report["metadata"]);
    const text = (key: string) => (typeof metadata?.[key] === "string" ? (metadata[key] as string) : "");
    const label = text("email") || text("accountId") || text("planType") || provider;
    const entry = providers.get(provider) ?? { rows: [] };
    entry.rows.push({ label, windows });
    const recordedAt = isoFromMillis(report["fetchedAt"]);
    if (recordedAt && (!entry.recordedAt || recordedAt > entry.recordedAt)) entry.recordedAt = recordedAt;
    providers.set(provider, entry);
  }
  return providers;
}
