/**
 * OSC 7501 attention-state parser (Doriterm / herdr convention).
 *
 * Agents emit `\x1b]7501;<payload>\x07` or `\x1b]7501;<payload>\x1b\\` to signal
 * when they need user input (`needs_you`), are actively working (`working`),
 * finished (`done`), or idle (`idle`).
 */

export type TerminalAttentionState = "needs_you" | "working" | "done" | "idle";

export interface Osc7501Report {
  state: TerminalAttentionState;
  msg?: string;
  title?: string;
  app?: string;
}

const OSC_7501_PATTERN = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;

function normalizeState(raw: string | undefined): TerminalAttentionState | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase().replaceAll(/[\s-]+/gu, "_");
  if (v === "needs_you" || v === "need_you" || v === "waiting" || v === "attention" || v === "prompt") {
    return "needs_you";
  }
  if (v === "working" || v === "running" || v === "busy" || v === "thinking") return "working";
  if (v === "done" || v === "completed" || v === "finished" || v === "success") return "done";
  if (v === "idle" || v === "clear" || v === "ready") return "idle";
  return undefined;
}

export function parseOsc7501Payload(raw: string): Osc7501Report | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const state = normalizeState(typeof obj.state === "string" ? obj.state : undefined);
      if (!state) return undefined;
      return {
        state,
        ...(typeof obj.msg === "string" && obj.msg.trim() ? { msg: obj.msg.trim().slice(0, 200) } : {}),
        ...(typeof obj.title === "string" && obj.title.trim() ? { title: obj.title.trim().slice(0, 120) } : {}),
        ...(typeof obj.app === "string" && obj.app.trim() ? { app: obj.app.trim().slice(0, 64) } : {}),
      };
    } catch {
      return undefined;
    }
  }
  // Bare state word ("needs_you") or semicolon/comma separated key=value pairs
  const bare = normalizeState(trimmed);
  if (bare) return { state: bare };
  const map: Record<string, string> = {};
  for (const part of trimmed.split(/[;,]/u)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    map[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  const state = normalizeState(map.state);
  if (!state) return undefined;
  return {
    state,
    ...(map.msg ? { msg: map.msg.slice(0, 200) } : {}),
    ...(map.title ? { title: map.title.slice(0, 120) } : {}),
    ...(map.app ? { app: map.app.slice(0, 64) } : {}),
  };
}

/**
 * Extracts all OSC 7501 reports from a terminal output chunk (keeping a small tail buffer
 * across chunk boundaries so split escape sequences are never missed).
 */
export class Osc7501Scanner {
  private tail = "";

  feed(chunk: string): Osc7501Report[] {
    const combined = this.tail + chunk;
    const reports: Osc7501Report[] = [];
    OSC_7501_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = OSC_7501_PATTERN.exec(combined)) !== null) {
      const parsed = parseOsc7501Payload(match[1] ?? "");
      if (parsed) reports.push(parsed);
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
}
