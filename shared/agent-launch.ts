/*
 * Adapted from Ovis (https://github.com/devswha/ovis), MIT License, Copyright (c) 2026 devswha
 * (shared/launch-rules.ts): the effort levels each CLI takes and the model-name rule.
 */
import type { AgentKindId } from "./agent-contract.js";

export interface AgentLaunchOptions {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
export const OMP_APPROVAL_MODES = ["always-ask", "always-ask-cached", "write", "yolo"] as const;
export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const ANTIGRAVITY_MODES = ["default", "accept-edits", "auto", "plan"] as const;

export const MODEL_NAME = /^[A-Za-z0-9][\w.:/-]*(?:\[[A-Za-z0-9]+\])?$/u;

const FIELDS = ["model", "effort", "permissionMode"] as const;

const SUPPORTED: Partial<Record<AgentKindId, Partial<Record<(typeof FIELDS)[number], readonly string[] | "model">>>> = {
  claude: { model: "model", effort: CLAUDE_EFFORTS, permissionMode: CLAUDE_PERMISSION_MODES },
  codex: { model: "model", effort: CODEX_EFFORTS },
  antigravity: { model: "model", effort: ANTIGRAVITY_EFFORTS, permissionMode: ANTIGRAVITY_MODES },
  omp: { model: "model", permissionMode: OMP_APPROVAL_MODES },
};

export function launchOptionsFault(agentKind: AgentKindId, options: unknown): string | null {
  if (options === undefined || options === null) return null;
  if (typeof options !== "object" || Array.isArray(options)) return "Launch options must be an object";
  const supported = SUPPORTED[agentKind] ?? {};
  for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (!(FIELDS as readonly string[]).includes(key)) return `Unknown launch option: ${key}`;
    const rule = supported[key as (typeof FIELDS)[number]];
    if (!rule) return `${agentKind} does not take ${key}`;
    if (typeof value !== "string" || value.length === 0 || value.length > 100)
      return `${key} must be a short string`;
    if (rule === "model" ? !MODEL_NAME.test(value) : !rule.includes(value))
      return `${key} ${JSON.stringify(value)} is not one ${agentKind} takes`;
  }
  return null;
}

export function launchOptions(agentKind: AgentKindId, options: unknown): AgentLaunchOptions | undefined {
  const fault = launchOptionsFault(agentKind, options);
  if (fault) throw new Error(fault);
  if (!options) return undefined;
  const picked: AgentLaunchOptions = {};
  for (const key of FIELDS) {
    const value = (options as Record<string, unknown>)[key];
    if (typeof value === "string") picked[key] = value;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

export function launchArgs(agentKind: AgentKindId, options: AgentLaunchOptions | undefined): string[] {
  if (!options) return [];
  const args: string[] = [];
  if (agentKind === "claude") {
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    if (options.permissionMode) args.push("--permission-mode", options.permissionMode);
  } else if (agentKind === "codex") {
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("-c", `model_reasoning_effort="${options.effort}"`);
  } else if (agentKind === "antigravity") {
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    if (options.permissionMode && options.permissionMode !== "default") args.push("--mode", options.permissionMode);
  } else if (agentKind === "omp") {
    if (options.model) args.push(`--model=${options.model}`);
    if (options.permissionMode) args.push(`--approval-mode=${options.permissionMode}`);
  }
  return args;
}
