import type { SessionStatus } from "./agent-contract.js";

export type ResourceSessionKind = "omp" | "acp" | "terminal";
export type ResourceMemoryMetric = "footprint" | "rss" | "mixed";
export type ResourceProcessMetric = "footprint" | "rss";
export type ResourceSessionState = "running" | "exited" | "unknown-pid";
export type MemoryPressureLevel = "normal" | "warning" | "critical";
export type WebKitAttribution = "attributed" | "none" | "unavailable";

export interface ResourceProcess {
  pid: number;
  name: string;
  memoryBytes: number;
  cpuPercent: number;
  metric: ResourceProcessMetric;
}

export interface ResourceGroup {
  memoryBytes: number;
  cpuPercent: number;
  processCount: number;
  top: ResourceProcess[];
}

export interface ResourceSessionUsage extends ResourceGroup {
  kind: ResourceSessionKind;
  id: string;
  pid: number | null;
  state: ResourceSessionState;
}

export interface ResourceRootUsage extends ResourceGroup {
  pid: number;
  name: string;
}

export interface ResourceAppUsage extends ResourceGroup {
  pid: number;
  webkit: WebKitAttribution;
}

export interface ResourceSystemUsage {
  totalBytes: number | null;
  pressure: MemoryPressureLevel | null;
  availablePercent: number | null;
}

export interface ResourceSnapshot {
  takenAtMs: number;
  memoryMetric: ResourceMemoryMetric;
  cpuSource: "ps";
  system: ResourceSystemUsage;
  app: ResourceAppUsage;
  terminalHost: ResourceRootUsage | null;
  terminalError: string | null;
  sessions: ResourceSessionUsage[];
  others: ResourceRootUsage[];
}

export interface ResourceStopTarget {
  kind: ResourceSessionKind;
  id: string;
}

export interface ResourceStopPrompt {
  message: string;
  detail: string;
}

export interface ResourcesDesktopBridge {
  snapshot(): Promise<ResourceSnapshot>;
  stopSession(target: ResourceStopTarget, prompt: ResourceStopPrompt): Promise<boolean>;
}

export const LONG_IDLE_MS = 2 * 60 * 60 * 1000;

const ACTIVE_STATUSES: ReadonlySet<SessionStatus> = new Set(["running", "starting"]);

function invalid(field: string): never {
  throw new Error(`invalid resource snapshot: ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function count(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(field);
  return value;
}

function optionalCount(value: unknown, field: string): number | null {
  return value === null || value === undefined ? null : count(value, field);
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(field);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) invalid(field);
  return value as T;
}

function list<T>(value: unknown, field: string, item: (entry: unknown, at: string) => T): T[] {
  if (!Array.isArray(value)) invalid(field);
  return value.map((entry, index) => item(entry, `${field}[${index}]`));
}

function parseProcess(value: unknown, field: string): ResourceProcess {
  const raw = record(value, field);
  return {
    pid: count(raw.pid, `${field}.pid`),
    name: text(raw.name, `${field}.name`),
    memoryBytes: count(raw.memoryBytes, `${field}.memoryBytes`),
    cpuPercent: count(raw.cpuPercent, `${field}.cpuPercent`),
    metric: oneOf(raw.metric, ["footprint", "rss"] as const, `${field}.metric`),
  };
}

function parseGroup(raw: Record<string, unknown>, field: string): ResourceGroup {
  return {
    memoryBytes: count(raw.memoryBytes, `${field}.memoryBytes`),
    cpuPercent: count(raw.cpuPercent, `${field}.cpuPercent`),
    processCount: count(raw.processCount, `${field}.processCount`),
    top: list(raw.top, `${field}.top`, parseProcess),
  };
}

function parseRoot(value: unknown, field: string): ResourceRootUsage {
  const raw = record(value, field);
  return {
    ...parseGroup(raw, field),
    pid: count(raw.pid, `${field}.pid`),
    name: text(raw.name, `${field}.name`),
  };
}

function parseSession(value: unknown, field: string): ResourceSessionUsage {
  const raw = record(value, field);
  return {
    ...parseGroup(raw, field),
    kind: oneOf(raw.kind, ["omp", "acp", "terminal"] as const, `${field}.kind`),
    id: text(raw.id, `${field}.id`),
    pid: optionalCount(raw.pid, `${field}.pid`),
    state: oneOf(raw.state, ["running", "exited", "unknown-pid"] as const, `${field}.state`),
  };
}

export function parseResourceSnapshot(value: unknown): ResourceSnapshot {
  const raw = record(value, "snapshot");
  const system = record(raw.system, "system");
  const app = record(raw.app, "app");
  return {
    takenAtMs: count(raw.takenAtMs, "takenAtMs"),
    memoryMetric: oneOf(raw.memoryMetric, ["footprint", "rss", "mixed"] as const, "memoryMetric"),
    cpuSource: oneOf(raw.cpuSource, ["ps"] as const, "cpuSource"),
    system: {
      totalBytes: optionalCount(system.totalBytes, "system.totalBytes"),
      pressure:
        system.pressure === null || system.pressure === undefined
          ? null
          : oneOf(system.pressure, ["normal", "warning", "critical"] as const, "system.pressure"),
      availablePercent: optionalCount(system.availablePercent, "system.availablePercent"),
    },
    app: {
      ...parseGroup(app, "app"),
      pid: count(app.pid, "app.pid"),
      webkit: oneOf(app.webkit, ["attributed", "none", "unavailable"] as const, "app.webkit"),
    },
    terminalHost:
      raw.terminalHost === null || raw.terminalHost === undefined
        ? null
        : parseRoot(raw.terminalHost, "terminalHost"),
    terminalError:
      raw.terminalError === null || raw.terminalError === undefined
        ? null
        : text(raw.terminalError, "terminalError"),
    sessions: list(raw.sessions, "sessions", parseSession),
    others: list(raw.others, "others", parseRoot),
  };
}

export function sessionIdleMs(
  session: { status: SessionStatus; updatedAtMs?: number },
  now: number,
): number | null {
  if (ACTIVE_STATUSES.has(session.status)) return 0;
  if (typeof session.updatedAtMs !== "number" || !Number.isFinite(session.updatedAtMs)) return null;
  return Math.max(0, now - session.updatedAtMs);
}

export function isLongIdle(
  session: { status: SessionStatus; updatedAtMs?: number },
  now: number,
  threshold = LONG_IDLE_MS,
): boolean {
  const idle = sessionIdleMs(session, now);
  return idle !== null && idle >= threshold;
}

export function acpProcessSessionKey(processId: string): string {
  return processId.replace(/-[0-9a-z]+-\d+$/u, "");
}

function acpSessionKey(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 120);
}

export function resourceSessionMatches(
  usage: Pick<ResourceSessionUsage, "kind" | "id">,
  sessionId: string,
): boolean {
  if (usage.kind !== "acp") return usage.id === sessionId;
  return acpProcessSessionKey(usage.id) === acpSessionKey(sessionId);
}

export function heaviestChild(usage: ResourceGroup & { pid: number | null }): ResourceProcess | undefined {
  return usage.top.find((process) => process.pid !== usage.pid);
}
