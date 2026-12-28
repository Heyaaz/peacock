import type { DelegationInputState } from "./native-delegation";

export interface TerminalRow {
  generation: number;
  running: boolean;
  exitCode?: number;
  input?: {
    seq: number;
    submitSeq: number;
    submitAgeMs?: number;
    typed?: number;
    submitHash?: string;
    submitPasted?: boolean;
    submitSame?: number[];
    blindSeq?: number;
    stashSeq?: number;
  };
}

export interface PromptDigests {
  typed: string;
  unwrapped?: string;
}

export const SUBMIT_CONFIRM_MS = 5_000;
const PASTE_WRAPPER = /(^|\n\n)<pasted_content id="([0-9a-f]{4})">\n([\s\S]*?)\n<\/pasted_content id="\2">(\n|$)/gu;
const PASTE_TAG = /<\/?pasted_content/u;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function unwrapPastes(prompt: string): string | undefined {
  const text = prompt.replace(/\r\n?/gu, "\n");
  const unwrapped = text.replace(PASTE_WRAPPER, "$3");
  return unwrapped === text || PASTE_TAG.test(unwrapped) ? undefined : unwrapped;
}

export async function promptDigests(prompt: string): Promise<PromptDigests> {
  const unwrapped = unwrapPastes(prompt);
  return {
    typed: await promptDigest(prompt),
    ...(unwrapped !== undefined ? { unwrapped: await promptDigest(unwrapped) } : {}),
  };
}

export async function promptDigest(prompt: string): Promise<string> {
  const text = prompt.replace(/\r\n?/gu, "\n").trim();
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function parseTerminalRow(rows: unknown, sessionId: string): TerminalRow | undefined {
  if (!Array.isArray(rows)) return undefined;
  const found = rows.find(
    (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && (row as { id?: unknown }).id === sessionId,
  );
  if (!found) return undefined;
  const input = found.input && typeof found.input === "object" ? (found.input as Record<string, unknown>) : undefined;
  const seq = count(input?.seq);
  const submitSeq = count(input?.submitSeq);
  const submitAgeMs = count(input?.submitAgeMs);
  const typed = count(input?.typed);
  const submitHash = typeof input?.submitHash === "string" ? input.submitHash : undefined;
  const submitPasted = input?.submitPasted === true;
  const submitSame = Array.isArray(input?.submitSame)
    ? input.submitSame.flatMap((value) => count(value) ?? [])
    : undefined;
  const blindSeq = count(input?.blindSeq);
  const stashSeq = count(input?.stashSeq);
  const exitCode = typeof found.exitCode === "number" ? found.exitCode : undefined;
  return {
    generation: count(found.generation) ?? 0,
    running: found.running === true,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(seq !== undefined && submitSeq !== undefined
      ? {
          input: {
            seq,
            submitSeq,
            ...(submitAgeMs !== undefined ? { submitAgeMs } : {}),
            ...(typed !== undefined ? { typed } : {}),
            ...(submitHash !== undefined ? { submitHash } : {}),
            ...(submitPasted ? { submitPasted } : {}),
            ...(submitSame !== undefined ? { submitSame } : {}),
            ...(blindSeq !== undefined ? { blindSeq } : {}),
            ...(stashSeq !== undefined ? { stashSeq } : {}),
          },
        }
      : {}),
  };
}

interface Confirmed {
  generation: number;
  seq: number;
  hash: string;
  restored: boolean;
}

export class TerminalInputLedger {
  private readonly confirmed = new Map<string, Confirmed>();
  private readonly answered = new Map<string, { generation: number; counts: Map<string, number> }>();

  confirm(sessionId: string, row: TerminalRow | undefined, digests: PromptDigests | undefined): void {
    const input = row?.input;
    if (!row || !input || digests === undefined) return;
    let answered = this.answered.get(sessionId);
    if (answered?.generation !== row.generation) {
      answered = { generation: row.generation, counts: new Map() };
      this.answered.set(sessionId, answered);
    }
    for (const digest of [digests.typed, digests.unwrapped])
      if (digest !== undefined) answered.counts.set(digest, (answered.counts.get(digest) ?? 0) + 1);
    const { submitSeq, submitHash, submitPasted, submitSame, submitAgeMs, blindSeq, stashSeq } = input;
    if (submitSeq === 0 || submitHash === undefined) return;
    if (submitHash !== digests.typed && !(submitPasted && submitHash === digests.unwrapped)) return;
    const mark = this.confirmed.get(sessionId);
    const since = mark?.generation === row.generation && mark.seq <= submitSeq ? mark.seq : 0;
    const waiting = (submitSame ?? [submitSeq]).filter((seq) => seq > since).length;
    if (waiting === 0 || (answered.counts.get(submitHash) ?? 0) < waiting) return;
    if ((blindSeq ?? 0) > since && (submitAgeMs === undefined || submitAgeMs > SUBMIT_CONFIRM_MS)) return;
    this.confirmed.set(sessionId, {
      generation: row.generation,
      seq: submitSeq,
      hash: submitHash,
      restored: (stashSeq ?? 0) > since,
    });
    this.answered.delete(sessionId);
  }

  state(sessionId: string, row: TerminalRow | undefined): DelegationInputState {
    if (!row?.running || !row.input) return "unknown";
    const { seq, submitSeq, typed, submitHash } = row.input;
    if (seq === 0) return "empty";
    if (submitSeq === 0) return typed === 0 ? "empty" : typed === undefined ? "unknown" : "draft";
    const mark = this.confirmed.get(sessionId);
    if (!mark || mark.generation !== row.generation) return "unknown";
    if (mark.restored || submitSeq !== mark.seq || submitHash !== mark.hash) return "draft";
    return seq === mark.seq || typed === 0 ? "empty" : "draft";
  }

  forget(sessionId: string): void {
    this.confirmed.delete(sessionId);
    this.answered.delete(sessionId);
  }
}
