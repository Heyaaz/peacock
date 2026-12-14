export interface MentionToken {
  start: number;
  end: number;
  query: string;
}

export function activeMention(value: string, caret: number): MentionToken | null {
  let start = caret;
  while (start > 0 && !/\s/u.test(value[start - 1]!)) start -= 1;
  if (value[start] !== "@") return null;
  let end = caret;
  while (end < value.length && !/\s/u.test(value[end]!)) end += 1;
  return { start, end, query: value.slice(start + 1, end) };
}

export function withoutMention(
  value: string,
  token: MentionToken,
): { value: string; caret: number } {
  const before = value.slice(0, token.start);
  let after = value.slice(token.end);
  if ((before === "" || /\s$/u.test(before)) && after.startsWith(" "))
    after = after.slice(1);
  return { value: before + after, caret: before.length };
}

export function withMentionText(
  value: string,
  token: MentionToken,
  path: string,
): { value: string; caret: number } {
  const before = value.slice(0, token.start);
  const after = value.slice(token.end);
  const written = `@${path}`;
  return {
    value: before + written + (after.startsWith(" ") ? after : ` ${after}`),
    caret: before.length + written.length + 1,
  };
}

export interface MentionCandidates {
  paths: readonly string[];
  lower: readonly string[];
  nameStart: readonly number[];
}

export function mentionCandidates(paths: readonly string[]): MentionCandidates {
  return {
    paths,
    lower: paths.map((value) => value.toLowerCase()),
    nameStart: paths.map((value) => value.lastIndexOf("/") + 1),
  };
}

const NAME_PREFIX = 0;
const NAME_SUBSTRING = 1;
const PATH_SUBSTRING = 2;
const NAME_SUBSEQUENCE = 3;
const PATH_SUBSEQUENCE = 4;

function subsequenceCost(text: string, query: string, from: number): number {
  let cost = 0;
  let position = from;
  for (const letter of query) {
    const found = text.indexOf(letter, position);
    if (found < 0) return -1;
    cost += found - position;
    const previous = found === 0 ? "/" : text[found - 1]!;
    if (!"/-_. ".includes(previous)) cost += 1;
    position = found + 1;
  }
  return cost;
}

function matchCost(candidates: MentionCandidates, index: number, query: string): number {
  const text = candidates.lower[index]!;
  const nameStart = candidates.nameStart[index]!;
  const length = text.length;
  const rank = (tier: number, quality: number): number =>
    tier * 1e9 + quality * 1e4 + length;
  const inName = text.indexOf(query, nameStart);
  if (inName === nameStart) return rank(NAME_PREFIX, 0);
  if (inName >= 0) return rank(NAME_SUBSTRING, inName - nameStart);
  const inPath = text.indexOf(query);
  if (inPath >= 0) return rank(PATH_SUBSTRING, inPath);
  const nameCost = subsequenceCost(text, query, nameStart);
  if (nameCost >= 0) return rank(NAME_SUBSEQUENCE, nameCost);
  const pathCost = subsequenceCost(text, query, 0);
  if (pathCost >= 0) return rank(PATH_SUBSEQUENCE, pathCost);
  return -1;
}

export function rankMentionCandidates(
  candidates: MentionCandidates,
  query: string,
  limit: number,
): string[] {
  const needle = query.toLowerCase();
  const kept: Array<{ cost: number; index: number }> = [];
  for (let index = 0; index < candidates.paths.length; index += 1) {
    const cost = needle
      ? matchCost(candidates, index, needle)
      : candidates.nameStart[index]! * 1e4 + candidates.lower[index]!.length;
    if (cost < 0) continue;
    if (kept.length === limit && cost >= kept[limit - 1]!.cost) continue;
    let slot = kept.length;
    while (slot > 0 && kept[slot - 1]!.cost > cost) slot -= 1;
    kept.splice(slot, 0, { cost, index });
    if (kept.length > limit) kept.pop();
  }
  return kept.map((entry) => candidates.paths[entry.index]!);
}

export type MentionKeyAction = "next" | "previous" | "choose" | "dismiss" | "swallow";

export function mentionKeyAction(
  event: {
    key: string;
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    composing: boolean;
    afterCommit: boolean;
  },
  hasCandidates: boolean,
): MentionKeyAction | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.composing)
    return event.key === "Enter" && !event.shiftKey ? "swallow" : null;
  if (event.key === "Escape" || event.key === "Esc") return "dismiss";
  if (event.key === "Enter" && !event.shiftKey && event.afterCommit) return "swallow";
  if (!hasCandidates) return null;
  if (event.key === "ArrowDown") return "next";
  if (event.key === "ArrowUp") return "previous";
  if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey))
    return "choose";
  return null;
}
