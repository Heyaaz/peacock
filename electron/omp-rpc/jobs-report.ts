import type { BackgroundJobSnapshot } from "../../shared/agent-contract.js";

const JOB_LINE = /\[([^\]\s]+)\] ([\w-]+) \(([\w-]+)\) \u2014 (.*)$/u;
const DURATION_PART = /^(\d+(?:\.\d+)?)(ms|d|h|m|s)\s*/u;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const RAILS = /^[\s\u2500-\u257f|+`'-]+/u;

function duration(tail: string): { ms?: number; label?: string; rest: string } {
  let rest = tail.trim();
  let ms = 0;
  let parts = 0;
  for (let match = DURATION_PART.exec(rest); match; match = DURATION_PART.exec(rest)) {
    ms += Number(match[1]) * UNIT_MS[match[2]!]!;
    parts += 1;
    rest = rest.slice(match[0].length);
  }
  if (parts === 0) return { rest };
  return { ms, label: tail.trim().slice(0, tail.trim().length - rest.length).trim(), rest: rest.trim() };
}

function fencedBody(text: string): string[] {
  const lines = text.split("\n");
  const open = lines.findIndex((line) => /^`{3,}/u.test(line.trim()));
  if (open < 0) return lines;
  const fence = lines[open]!.trim().match(/^`+/u)![0];
  const close = lines.findIndex((line, index) => index > open && line.trim() === fence);
  return lines.slice(open + 1, close < 0 ? undefined : close);
}

export function parseJobsReport(text: string, now = Date.now()): BackgroundJobSnapshot[] | undefined {
  if (/^No background jobs/mu.test(text)) return [];
  if (!/^Background Jobs$/mu.test(text)) return undefined;
  const jobs: BackgroundJobSnapshot[] = [];
  let current: BackgroundJobSnapshot | undefined;
  for (const line of fencedBody(text)) {
    const match = JOB_LINE.exec(line);
    if (match) {
      const time = duration(match[4]!);
      current = {
        id: match[1]!,
        type: match[2]!,
        status: match[3]!,
        ...(time.label ? { elapsed: time.label } : {}),
        ...(time.ms !== undefined && match[3] === "running" ? { startedAtMs: now - time.ms } : {}),
        ...(time.rest ? { agentId: time.rest } : {}),
      };
      jobs.push(current);
      continue;
    }
    const detail = line.replace(RAILS, "").trim();
    if (current && detail && current.detail === undefined && detail !== current.id) current.detail = detail.slice(0, 300);
  }
  return jobs;
}
