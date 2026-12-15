import { isValidMaxSteps, resolveMaxSteps } from "./automation-step-limit.js";
import type {
  AutomationInput,
  AutomationSchedule,
} from "./automation-ipc.js";

const MAX_NAME = 200;
const MAX_PROMPT = 20_000;
const validTime = /^([01]\d|2[0-3]):[0-5]\d$/;
const validThinking = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function validateAutomationInput(input: unknown): AutomationInput {
  if (!input || typeof input !== "object")
    throw new Error("automation input must be an object");
  const value = input as Record<string, unknown>;
  if (typeof value.name !== "string" || !value.name.trim() || value.name.length > MAX_NAME)
    throw new Error("invalid automation name");
  if (typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > MAX_PROMPT)
    throw new Error("invalid automation prompt");
  if (typeof value.workspace !== "string" || !value.workspace.startsWith("/"))
    throw new Error("workspace must be absolute");
  const schedule = value.schedule as Record<string, unknown> | undefined;
  if (
    !schedule ||
    !["daily", "weekdays", "weekly"].includes(String(schedule.kind)) ||
    typeof schedule.time !== "string" ||
    !validTime.test(schedule.time)
  )
    throw new Error("invalid schedule");
  if (
    schedule.kind === "weekly" &&
    (!Number.isInteger(schedule.weekday) ||
      Number(schedule.weekday) < 0 ||
      Number(schedule.weekday) > 6)
  )
    throw new Error("weekly schedule requires weekday");
  if (
    schedule.weekday !== undefined &&
    (!Number.isInteger(schedule.weekday) ||
      Number(schedule.weekday) < 0 ||
      Number(schedule.weekday) > 6)
  )
    throw new Error("invalid weekday");
  if (typeof value.enabled !== "boolean" || typeof value.worktree !== "boolean")
    throw new Error("enabled and worktree are required");
  if (
    value.modelProfile !== undefined &&
    (typeof value.modelProfile !== "string" || value.modelProfile.length > 200)
  )
    throw new Error("invalid model profile");
  if (
    value.thinking !== undefined &&
    (typeof value.thinking !== "string" || !validThinking.has(value.thinking))
  )
    throw new Error("invalid thinking");
  if (value.maxSteps !== undefined && !isValidMaxSteps(value.maxSteps))
    throw new Error("invalid max steps");
  return {
    name: value.name.trim(),
    prompt: value.prompt,
    workspace: value.workspace,
    schedule: {
      kind: schedule.kind as AutomationSchedule["kind"],
      time: schedule.time as AutomationSchedule["time"],
      ...(schedule.weekday === undefined ? {} : { weekday: schedule.weekday as number }),
    },
    enabled: value.enabled,
    modelProfile: value.modelProfile as string | undefined,
    thinking: value.thinking as string | undefined,
    worktree: value.worktree,
    maxSteps: resolveMaxSteps(value.maxSteps as number | undefined),
  };
}

export function nextAutomationRun(schedule: AutomationSchedule, from: Date): string {
  const next = new Date(from);
  const [hour, minute] = schedule.time.split(":").map(Number);
  next.setSeconds(0, 0);
  next.setHours(hour, minute);
  if (schedule.kind === "weekly") {
    let delta = ((schedule.weekday ?? 0) - next.getDay() + 7) % 7;
    if (!delta && next <= from) delta = 7;
    next.setDate(next.getDate() + delta);
  } else if (schedule.kind === "weekdays") {
    while (next <= from || next.getDay() === 0 || next.getDay() === 6)
      next.setDate(next.getDate() + 1);
  } else if (next <= from) {
    next.setDate(next.getDate() + 1);
  }
  return next.toISOString();
}

export function automationRunPlan(schedule: AutomationSchedule, now: Date) {
  const occurrence = new Date(now);
  const [hour, minute] = schedule.time.split(":").map(Number);
  occurrence.setSeconds(0, 0);
  occurrence.setHours(hour, minute);
  const allowed = (date: Date): boolean =>
    schedule.kind !== "weekdays" || (date.getDay() !== 0 && date.getDay() !== 6);
  while (
    occurrence > now ||
    !allowed(occurrence) ||
    (schedule.kind === "weekly" && occurrence.getDay() !== schedule.weekday)
  )
    occurrence.setDate(occurrence.getDate() - 1);
  const scheduledFor = occurrence.toISOString();
  const lateMs = now.getTime() - occurrence.getTime();
  if (lateMs > 7 * 24 * 60 * 60_000)
    return {
      kind: "missed-window" as const,
      scheduledFor,
      reason: "7일이 지난 놓친 실행은 보충하지 않습니다.",
    };
  if (lateMs <= 5 * 60_000) return { kind: "scheduled" as const, scheduledFor };
  return {
    kind: "catch-up" as const,
    scheduledFor,
    reason: "잠자기 등으로 예약 시각보다 늦게 보충 실행했습니다.",
  };
}
