import { homedir } from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type {
  AgentEvent,
  AgentSession,
  AgentControlPreferences,
  ImageAttachment,
  ManagedWorktree,
  PermissionOption,
  ToolActivity,
} from "../shared/agent-contract.js";
import { DEFAULT_MODEL_PRESET } from "../shared/agent-contract.js";
import type { CommandRuleDecision, CommandRuleMatch } from "../shared/command-rules.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import type { WorktreePreparation } from "./worktree-service.js";
import {
  GjcSdkCli,
  SdkCliError,
  brokerExec,
  freshOperationRef,
  isLifecycleUncertain,
  isSessionMissing,
  isSessionUnreachable,
  type SdkSessionRow,
} from "./gjc-sdk-cli.js";

export { brokerExec };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data?: string; mimeType?: string }
  | { type: "resource_link"; uri: string; name?: string }
  | { type: "resource"; resource?: unknown }
  | { type: "unknown" };

export type ToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | string;

export interface AvailableCommand {
  name: string;
  description?: string | null;
  input?: { hint?: string } | null;
}

export type SessionConfigOption =
  | {
      type: "select";
      id: string;
      name: string;
      category?: string | null;
      currentValue?: string | boolean | null;
      options: Array<Record<string, unknown>>;
    }
  | {
      type: "boolean";
      id: string;
      name: string;
      category?: string | null;
      currentValue?: string | boolean | null;
    };

export interface SessionInfo {
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  updatedAt?: string | null;
}

export interface PlanEntry {
  content: string;
  status?: "pending" | "in_progress" | "completed" | string;
  priority?: string;
}

export interface ToolCallFields {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: ToolCallStatus;
  content?: unknown[];
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: Array<{ path?: string }>;
  _meta?: Record<string, unknown>;
}

export type SessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: ContentBlock; messageId?: string }
  | {
      sessionUpdate: "agent_message_chunk";
      content: ContentBlock;
      messageId?: string;
    }
  | {
      sessionUpdate: "agent_thought_chunk";
      content: ContentBlock;
      messageId?: string;
    }
  | ({ sessionUpdate: "tool_call" } & ToolCallFields)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallFields)
  | {
      sessionUpdate: "session_info_update";
      title?: string | null;
      updatedAt?: string | null;
      phase?: string | null;
      _meta?: Record<string, unknown>;
    }
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: AvailableCommand[] }
  | { sessionUpdate: "config_option_update"; configOptions: SessionConfigOption[] }
  | { sessionUpdate: "current_mode_update"; currentModeId?: string }
  | { sessionUpdate: "usage_update"; used: number; size: number };

export interface SessionNotification {
  sessionId: string;
  update: SessionUpdate;
}

export interface SendMessageOptions {
  allowDestructive?: boolean;
}

export interface ResolvedMessageInput {
  text: string;
  images: Array<Omit<ImageAttachment, "token"> & { nativePath?: string }>;
  files: Array<Omit<import("../shared/agent-contract.js").FileAttachment, "token"> & {
    nativePath: string;
  }>;
}

export const GJC_ACCENT = "#ff8a34";
export const STARTUP_TIMEOUT_MS = 30_000;
export const HISTORY_SUMMARY_HEAD_BYTES = 128 * 1024;
export const TRANSCRIPT_RESCAN_WINDOW = 32;
export const TAIL_WINDOW_MS = 1_200;
export const TAIL_RETRY_BASE_MS = 200;
export const TAIL_RETRY_MAX_MS = 5_000;
export const LIFECYCLE_RECOVERY_ATTEMPTS = 20;
export const LIFECYCLE_RECOVERY_INTERVAL_MS = 250;
export const LIFECYCLE_RECOVERY_CLOCK_SLACK_MS = 2_000;
export const MAX_TOOL_TEXT = 12_000;
export const PROMPT_SETTLE_ATTEMPTS = 900;
export const PROMPT_SETTLE_INTERVAL_MS = 400;
export const ATTACH_RETRY_INTERVAL_MS = 15_000;
export const CONTEXT_USAGE_REFRESH_INTERVAL_MS = 5_000;
export const UNWATCHED_DETACH_GRACE_MS = 60_000;
export const LIVE_EVIDENCE_GRACE_MS = 25_000;
export const EFFORT_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const execFile = promisify(execFileCb);

export const RUN_STATE_TAIL_BYTES = 256 * 1024;

export interface PendingPermission {
  request: {
    sessionId: string;
    toolCall: {
      toolCallId: string;
      title?: string;
      toolName?: string;
      command?: string;
    };
    options: Array<{
      optionId: string;
      name: string;
      kind: PermissionOption["kind"];
    }>;
  };
  resolve: (response: PermissionResponse) => void;
}

export function awaitingApproval(pending: PendingPermission): Pick<ToolActivity, "status" | "permissionOptions"> {
  return {
    status: "approval-required",
    permissionOptions: pending.request.options.map(({ optionId, kind, name }) => ({ optionId, kind, name })),
  };
}

export interface PermissionResponse {
  outcome: { outcome: string; optionId?: string };
  comment?: string;
}

export interface GjcControllerOptions {
  workspace: string;
  executable?: string;
  modelPreset?: AgentControlPreferences["modelPreset"];
  permissionHandling?: AgentControlPreferences["permissionHandling"];
  sessionMetadata?: SessionMetadataStore;
  commandRules?: {
    decide(projectPath: string, toolName: string, command: string): Promise<CommandRuleMatch | undefined>;
    add(projectPath: string, prefix: string, decision: CommandRuleDecision): Promise<void>;
  };
  prepareWorktree?: (worktree: ManagedWorktree) => Promise<WorktreePreparation>;
  artifactDirectory?: string;
  emit: (event: AgentEvent) => void;
}

export const CLOCK_LABEL = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function nowLabel(): string {
  return CLOCK_LABEL.format(new Date());
}

export function recentLabel(timestamp: string | null | undefined): string {
  if (!timestamp) return "now";
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return "now";
  const elapsed = Math.max(0, Date.now() - parsed);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}

export function timestampMs(timestamp: string | null | undefined): number | undefined {
  if (!timestamp) return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function markUpdated(session: AgentSession, timestamp?: string): void {
  session.updatedAt = recentLabel(timestamp);
  session.updatedAtMs = timestampMs(timestamp) ?? Date.now();
}

export function parentSessionOf(
  envelope: string | undefined,
  sessionId: string,
): string | undefined {
  if (!envelope) return undefined;
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(envelope) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (row.type !== "session" || typeof row.parentSession !== "string")
    return undefined;
  const name = row.parentSession.trim().split("/").at(-1) ?? "";
  const id = (
    name.endsWith(".jsonl") ? name.slice(0, -`.jsonl`.length) : name
  )
    .split("_")
    .at(-1);
  return id && id !== sessionId ? id : undefined;
}

