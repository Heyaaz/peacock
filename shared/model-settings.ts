
export type ModelKind = "chat" | "tiny" | "search" | "image" | "tts" | "stt" | "judge" | "embedding" | "other";

export interface ModelSettingsModel {
  value: string;
  provider: string;
  id: string;
  name: string;
  kind: ModelKind;
  family?: string;
  intelligence?: number;
  tokensPerSecond?: number;
  contextWindow?: number;
  maxOutput?: number;
  cost?: { input: number; output: number };
  input?: string[];
  reasoning?: boolean;
  thinkingLevels?: string[];
  roles?: { role: string; auto?: boolean }[];
  current?: boolean;
  recent?: boolean;
  imageGeneration?: boolean;
  webSearch?: boolean;
}

export type ModelRoleSection = "chat" | "kind";

export const GJC_AGENT_ROLES = ["executor", "planner", "architect", "critic"] as const;
export type GjcAgentRole = (typeof GJC_AGENT_ROLES)[number];

export function isGjcAgentRole(value: string): value is GjcAgentRole {
  return (GJC_AGENT_ROLES as readonly string[]).includes(value);
}

export type ModelSettingsScope = "session" | "global";
export type ModelRoleSource = "session" | "preset" | "global" | "default";

export interface ModelSettingsRole {
  id: string;
  tag: string;
  description: string;
  section: ModelRoleSection;
  model?: string;
  autoModel?: string;
  thinking?: string;
  fallbacks: string[];
  cycle?: number;
  custom?: boolean;
  source?: ModelRoleSource;
}

export interface ModelSettingsProvider {
  id: string;
  models: number;
  signedIn?: boolean;
}

export interface ModelSettingsSnapshot {
  scope?: ModelSettingsScope;
  models: ModelSettingsModel[];
  roles: ModelSettingsRole[];
  providers: ModelSettingsProvider[];
  presets: string[];
  activePreset: string | null;
  compaction: { thresholdTokens?: number; thresholdPercent?: number; modelThresholds: Record<string, number> };
  thinkingLevels: string[];
  defaultThinkingLevel?: string;
  currentModel?: string;
}

export type ModelSettingsChange =
  | { type: "role"; role: string; model: string | null; thinking?: string | null }
  | { type: "fallbacks"; role: string; chain: string[] }
  | { type: "cycle"; order: string[] }
  | { type: "compaction"; model: string; tokens: number | null }
  | { type: "save-preset"; name: string }
  | { type: "apply-preset"; name: string };
