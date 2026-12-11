import type { ToolActivity, TranscriptItem } from "../backend/types";

/*
 * Spotting an agent that goes round in circles: the same tool, with the same arguments, giving the
 * same result, call after call. The idea is OpenBot's ("When a Bot goes round in circles",
 * docs/using-openbot.md); this reads the transcript the window already holds, so it works for every
 * backend and stops nothing by itself.
 */

/** The same call this many times in a row, with the same result each time, is a repeat. */
export const REPEAT_THRESHOLD = 3;

/**
 * Waiting and status checks (`sleep` then look again, a build's output read until it ends) repeat on
 * purpose, so they have to repeat much longer before they look stuck.
 */
export const POLLING_REPEAT_THRESHOLD = 10;

export interface RepeatedCall {
  /** The tool's name as the runtime reported it. */
  tool: string;
  /** How many finished calls in a row made the same call and got the same result. */
  count: number;
  /** One line naming the call, for a tooltip. */
  summary: string;
  /** A wait or status check, which is held to the higher threshold. */
  polling: boolean;
}

export interface RepeatedCallOptions {
  threshold?: number;
  pollingThreshold?: number;
}

/** A call that has a result to compare: running, queued and unanswered approvals have none yet. */
const FINISHED: ReadonlySet<ToolActivity["status"]> = new Set(["completed", "failed", "cancelled", "denied"]);

const POLLING_TOOL = /sleep|wait|poll|watch|monitor|bashoutput|taskoutput/iu;
const POLLING_COMMAND = /(?:^|[\s"'`;&|(])(?:sleep|wait|watch|poll)(?=$|[\s"'`;&|)])/iu;

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** JSON with its keys in order, so two spellings of the same arguments compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What the call was given, as a string two identical calls share. A terminal agent's transcript
 * records the arguments as JSON in `command`; another runtime may record a plain shell line, or
 * only the call's title.
 */
function argumentsKey(tool: ToolActivity): string {
  const raw = (tool.command ?? tool.description).trim();
  let body = collapse(raw);
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      // A shell tool's `description` only words what the command is for; the agent rewords it
      // each time without changing the call.
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && "command" in parsed) {
        const call = { ...(parsed as Record<string, unknown>) };
        delete call.description;
        body = canonical(call);
      } else body = canonical(parsed);
    } catch {
      // Not JSON after all: the whitespace-collapsed text stands.
    }
  }
  return tool.targetPath ? `${body}\u0000${tool.targetPath}` : body;
}

function callKey(tool: ToolActivity): string {
  return `${tool.name}\u0000${argumentsKey(tool)}`;
}

/** FNV-1a: enough to tell two outputs apart without keeping either. */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16);
}

/**
 * What the call came back with. An output the runtime kept only as an artifact cannot be compared,
 * so it counts as a result of its own: the streak can only miss a repeat, never invent one.
 */
function resultKey(tool: ToolActivity): string {
  if (tool.output === undefined && tool.outputArtifactId) return `${tool.status}|artifact:${tool.outputArtifactId}`;
  const output = collapse(tool.output ?? "");
  return `${tool.status}|${output.length}|${hash(output)}`;
}

function isPolling(tool: ToolActivity): boolean {
  return POLLING_TOOL.test(tool.name) || POLLING_COMMAND.test(argumentsKey(tool));
}

function summaryOf(tool: ToolActivity): string {
  const line = collapse(tool.description || tool.command || tool.name);
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * The call the newest turn keeps repeating, if it does: its last finished calls share a tool, its
 * arguments and its result. Words and thoughts between the calls do not break the run, a different
 * call does, and so does a different result (a build that moved on, a status that changed), which
 * resets it. A call still under way counts only if it is the same call again; a different one says
 * the agent has already tried something else. The user's own `!` commands are not the agent's calls.
 */
export function detectRepeatedCalls(
  items: readonly TranscriptItem[],
  options: RepeatedCallOptions = {},
): RepeatedCall | null {
  const threshold = options.threshold ?? REPEAT_THRESHOLD;
  const pollingThreshold = options.pollingThreshold ?? POLLING_REPEAT_THRESHOLD;
  const underway: ToolActivity[] = [];
  let head: ToolActivity | undefined;
  let headCall = "";
  let headResult = "";
  let count = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "message" && item.role === "user") break;
    if (item.kind !== "tool" || item.userShell) continue;
    if (head === undefined) {
      if (!FINISHED.has(item.status)) {
        underway.push(item);
        continue;
      }
      head = item;
      headCall = callKey(item);
      headResult = resultKey(item);
      count = 1;
      continue;
    }
    if (!FINISHED.has(item.status) || callKey(item) !== headCall || resultKey(item) !== headResult) break;
    count += 1;
  }
  if (head === undefined || count < Math.min(threshold, pollingThreshold)) return null;
  if (underway.some((call) => callKey(call) !== headCall)) return null;
  const polling = isPolling(head);
  if (count < (polling ? pollingThreshold : threshold)) return null;
  return { tool: head.name, count, summary: summaryOf(head), polling };
}
