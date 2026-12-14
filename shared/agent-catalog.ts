/*
 * Adapted from Ovis (https://github.com/devswha/ovis), MIT License, Copyright (c) 2026 devswha
 * (shared/agent-catalog.ts, shared/supported-agents.ts): the agent names, the
 * executables that mean an agent is installed, where each installer puts them,
 * and the version flag. See THIRD_PARTY_NOTICES.md.
 */
import type {
  AgentKindId,
  SessionCapabilities,
  SessionSurface,
} from "./agent-contract.js";

export interface AgentCatalogEntry {
  id: AgentKindId;
  name: string;
  binaries: readonly string[];
  installDirs: readonly string[];
  versionArgs: readonly string[];
  surfaces: readonly SessionSurface[];
  transcript: boolean;
  defaultSurface: SessionSurface;
  chatRuntime?: "omp-rpc" | "antigravity-acp";
  chatCapabilities?: Readonly<SessionCapabilities>;
  capabilities: Readonly<SessionCapabilities>;
}

const none: Readonly<SessionCapabilities> = {
  send: false,
  cancel: false,
  approvals: false,
  questions: false,
  goal: false,
  compact: false,
  sideQuestion: false,
  suggestion: false,
  modelConfig: false,
  thinking: false,
  fork: false,
  git: false,
  attachments: false,
  streaming: false,
  contextBreakdown: false,
  subagentControl: false,
  queueEdit: false,
  runtimeModes: false,
  exportHtml: false,
  sessionTree: false,
  userShell: false,
};

const terminalChat: Readonly<SessionCapabilities> = {
  ...none,
  send: true,
  cancel: true,
  approvals: true,
  git: true,
};

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    binaries: ["claude"],
    installDirs: ["~/.local/bin"],
    versionArgs: ["--version"],
    surfaces: ["terminal"],
    transcript: true,
    defaultSurface: "terminal",
    capabilities: terminalChat,
  },
  {
    id: "omp",
    name: "Oh My Pi",
    binaries: ["omp"],
    installDirs: ["~/.local/bin"],
    versionArgs: ["--version"],
    surfaces: ["terminal", "chat"],
    transcript: true,
    defaultSurface: "terminal",
    capabilities: terminalChat,
    chatRuntime: "omp-rpc",
    chatCapabilities: {
      ...none,
      send: true,
      cancel: true,
      approvals: true,
      questions: true,
      goal: true,
      fork: true,
      compact: true,
      sideQuestion: true,
      suggestion: true,
      modelConfig: true,
      thinking: true,
      git: true,
      attachments: true,
      streaming: true,
      contextBreakdown: true,
      subagentControl: true,
      queueEdit: true,
      runtimeModes: true,
      exportHtml: true,
      sessionTree: true,
      userShell: true,
    },
  },
  {
    id: "codex",
    name: "Codex",
    binaries: ["codex"],
    installDirs: ["~/.local/bin"],
    versionArgs: ["--version"],
    surfaces: ["terminal"],
    transcript: false,
    defaultSurface: "terminal",
    capabilities: { ...none, git: true },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    binaries: ["agy"],
    installDirs: ["~/.local/bin"],
    versionArgs: ["--version"],
    surfaces: ["terminal", "chat"],
    transcript: false,
    defaultSurface: "chat",
    capabilities: { ...none, git: true },
    chatRuntime: "antigravity-acp",
    chatCapabilities: {
      ...none,
      send: true,
      cancel: true,
      approvals: true,
      questions: true,
      compact: true,
      modelConfig: true,
      thinking: true,
      git: true,
      attachments: true,
      streaming: true,
    },
  },
  {
    id: "gjc",
    name: "GJC",
    binaries: ["gjc"],
    installDirs: ["~/.local/bin", "~/.bun/bin"],
    versionArgs: ["--version"],
    surfaces: ["chat"],
    transcript: false,
    defaultSurface: "chat",
    capabilities: {
      send: true,
      cancel: true,
      approvals: true,
      questions: true,
      goal: true,
      compact: true,
      sideQuestion: true,
      suggestion: true,
      modelConfig: true,
      thinking: true,
      fork: true,
      git: true,
      attachments: true,
      streaming: true,
      contextBreakdown: false,
      subagentControl: false,
      queueEdit: false,
      runtimeModes: false,
      exportHtml: false,
      sessionTree: false,
      userShell: false,
    },
  },
  {
    id: "shell",
    name: "Shell",
    binaries: [],
    installDirs: [],
    versionArgs: [],
    surfaces: ["terminal"],
    transcript: false,
    defaultSurface: "terminal",
    capabilities: none,
  },
];

const BY_ID = new Map<AgentKindId, AgentCatalogEntry>(
  AGENT_CATALOG.map((entry) => [entry.id, entry]),
);

export function agentCatalogEntry(id: AgentKindId): AgentCatalogEntry {
  const entry = BY_ID.get(id);
  if (!entry) throw new Error(`Unknown agent kind: ${id}`);
  return entry;
}

export function sessionRuntimeFor(id: AgentKindId, surface: SessionSurface): "gjc" | "herdr" | "omp-rpc" | "antigravity-acp" {
  if (id === "gjc") return "gjc";
  const entry = agentCatalogEntry(id);
  return surface === "chat" && entry.chatRuntime ? entry.chatRuntime : "herdr";
}

export function sessionAgentKind(session: { runtime?: string; agentKind?: AgentKindId }): AgentKindId | undefined {
  if (session.agentKind) return session.agentKind;
  if (session.runtime === "omp-rpc") return "omp";
  if (session.runtime === "antigravity-acp") return "antigravity";
  if (session.runtime === "herdr") return "shell";
  if (session.runtime === "gjc") return "gjc";
  return undefined;
}

export function agentSupportsSurface(
  id: AgentKindId,
  surface: SessionSurface,
): boolean {
  return agentCatalogEntry(id).surfaces.includes(surface);
}
