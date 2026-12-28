/**
 * OSC 7501 attention-state parser (Doriterm / herdr convention).
 *
 * Agents emit `\x1b]7501;<payload>\x07` or `\x1b]7501;<payload>\x1b\\` to signal
 * when they need user input (`needs_you`), are actively working (`working`),
 * finished (`done`), or idle (`idle`).
 */

export type TerminalAttentionState = "needs_you" | "working" | "done" | "idle" | "error";

export interface Osc7501Report {
  state: TerminalAttentionState;
  msg?: string;
  title?: string;
  app?: string;
  kind?: string;
  id?: string;
}

interface Osc7501Record {
  report: Osc7501Report;
  clear: boolean;
}

const COLON_RECORD_PATTERN = /^state=[^;,:=]*(?::[a-z_]+=[^;,:=]*)+$/iu;

const OSC_7501_PATTERN = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;

function normalizeState(raw: string | undefined): TerminalAttentionState | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase().replaceAll(/[\s-]+/gu, "_");
  if (
    v === "needs_you" ||
    v === "need_you" ||
    v === "waiting" ||
    v === "attention" ||
    v === "prompt" ||
    v === "blocked"
  ) {
    return "needs_you";
  }
  if (v === "working" || v === "running" || v === "busy" || v === "thinking") return "working";
  if (v === "done" || v === "completed" || v === "finished" || v === "success") return "done";
  if (v === "idle" || v === "clear" || v === "ready") return "idle";
  if (v === "error" || v === "failed") return "error";
  return undefined;
}

function isClear(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase() === "clear";
}

function parseOsc7501Record(raw: string): Osc7501Record | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const state = normalizeState(typeof obj.state === "string" ? obj.state : undefined);
      if (!state) return undefined;
      return {
        clear: isClear(obj.state),
        report: {
          state,
          ...(typeof obj.msg === "string" && obj.msg.trim() ? { msg: obj.msg.trim().slice(0, 200) } : {}),
          ...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title.trim().slice(0, 120) } : {}),
          ...(typeof obj.app === "string" && obj.app.trim() ? { app: obj.app.trim().slice(0, 64) } : {}),
          ...(typeof obj.kind === "string" && obj.kind.trim() ? { kind: obj.kind.trim().slice(0, 32) } : {}),
          ...(typeof obj.id === "string" && obj.id.trim() ? { id: obj.id.trim().slice(0, 128) } : {}),
        },
      };
    } catch {
      return undefined;
    }
  }
  const bare = normalizeState(trimmed);
  if (bare) return { clear: isClear(trimmed), report: { state: bare } };
  const map: Record<string, string> = {};
  for (const part of trimmed.split(COLON_RECORD_PATTERN.test(trimmed) ? /:/u : /[;,]/u)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    map[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  const state = normalizeState(map.state);
  const clear = isClear(map.state);
  if (!state) return undefined;
  return {
    clear,
    report: {
      state,
      ...(map.msg ? { msg: map.msg.slice(0, 200) } : {}),
      ...(map.title ? { title: map.title.slice(0, 120) } : {}),
      ...(map.app ? { app: map.app.slice(0, 64) } : {}),
      ...(map.kind ? { kind: map.kind.slice(0, 32) } : {}),
      ...(map.id ? { id: map.id.slice(0, 128) } : {}),
    },
  };
}

export function parseOsc7501Payload(raw: string): Osc7501Report | undefined {
  return parseOsc7501Record(raw)?.report;
}

export class Osc7501Scanner {
  private tail = "";
  private chat: Osc7501Report | undefined;
  private readonly dialogs = new Map<string, Osc7501Report>();

  feed(chunk: string): Osc7501Report[] {
    const combined = this.tail + chunk;
    const reports: Osc7501Report[] = [];
    OSC_7501_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = OSC_7501_PATTERN.exec(combined)) !== null) {
      const parsed = parseOsc7501Record(match[1] ?? "");
      const report = parsed ? this.settle(parsed) : undefined;
      if (report) reports.push(report);
      lastMatchEnd = match.index + match[0].length;
    }
    const remainder = combined.slice(lastMatchEnd);
    const escIdx = remainder.lastIndexOf("\x1b");
    if (escIdx >= 0 && remainder.length - escIdx < 512) {
      this.tail = remainder.slice(escIdx);
    } else {
      this.tail = "";
    }
    return reports;
  }

  private settle({ report, clear }: Osc7501Record): Osc7501Report | undefined {
    const id = report.id;
    if (id !== undefined && (clear || report.state === "needs_you")) {
      const open = this.dialogs.delete(id);
      if (!clear) {
        this.dialogs.set(id, report);
        return report;
      }
      if (!open) return undefined;
      return [...this.dialogs.values()].at(-1) ?? this.chat ?? { state: "working" };
    }
    if (clear) {
      this.dialogs.clear();
      this.chat = undefined;
      return report;
    }
    this.chat = report;
    return this.dialogs.size > 0 ? undefined : report;
  }
}
