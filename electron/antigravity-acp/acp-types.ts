/**
 * The slice of Agent Client Protocol v1 the Antigravity chat reads and writes.
 *
 * The protocol is JSON-RPC 2.0; these types mirror the SDK's v1 schema for the
 * methods and updates Gajae uses, so an older `agy` that sends fewer fields still
 * parses and a newer one's extra fields are ignored.
 */
export const ACP_PROTOCOL_VERSION = 1;

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: { load?: unknown; resume?: unknown; close?: unknown; list?: unknown };
  };
  agentInfo?: { name?: string; version?: string };
  authMethods?: { id: string; name: string; description?: string }[];
}

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string | null }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string | null;
      size?: number | null;
      title?: string | null;
      description?: string | null;
    }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string | null; text?: string; blob?: string };
    }
  | { type: "audio"; data: string; mimeType: string };

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpToolCallContent =
  | { type: "content"; content: AcpContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string }
  | { type: "session"; sessionId: string };

export interface AcpToolCall {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | null;
  status?: AcpToolStatus | null;
  content?: AcpToolCallContent[] | null;
  locations?: { path: string; line?: number | null }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpRequestPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type AcpConfigOptionValue = {
  value: string;
  name: string;
  description?: string | null;
};

export type AcpConfigOption = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: AcpConfigOptionValue[] | { group: string; name: string; options: AcpConfigOptionValue[] }[];
};

export interface AcpMode {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: AcpMode[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes?: AcpSessionModeState | null;
  configOptions?: AcpConfigOption[] | null;
  models?: { availableModels?: { modelId: string; name: string }[]; currentModelId?: string };
}

export interface AcpLoadSessionResult {
  modes?: AcpSessionModeState | null;
  configOptions?: AcpConfigOption[] | null;
}

export interface AcpPromptResponse {
  stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
  input?: { hint?: string } | null;
}

export interface AcpUsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
}

/** One `session/update` notification's `update` member. */
export interface AcpSessionUpdate {
  sessionUpdate: string;
  messageId?: string | null;
  content?: AcpContentBlock | AcpToolCallContent[];
  toolCallId?: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | null;
  status?: AcpToolStatus | null;
  locations?: { path: string; line?: number | null }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  entries?: { content: string; priority: string; status: "pending" | "in_progress" | "completed" }[];
  availableCommands?: AcpAvailableCommand[];
  currentModeId?: string;
  configOptions?: AcpConfigOption[];
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string } | null;
  severity?: string;
  description?: string | null;
}

export interface AcpSessionNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export interface AcpReadTextFileRequest {
  sessionId: string;
  path: string;
  line?: number | null;
  limit?: number | null;
}

export interface AcpReadTextFileResponse {
  content: string;
}

export interface AcpWriteTextFileRequest {
  sessionId: string;
  path: string;
  content: string;
}

/** One property of an `elicitation/create` form (ACP v1, form mode). */
export interface AcpElicitationField {
  type?: string;
  title?: string | null;
  description?: string | null;
  default?: unknown;
  enum?: string[] | null;
  oneOf?: { const?: string; title?: string; description?: string | null }[] | null;
  items?: {
    type?: string;
    enum?: string[] | null;
    oneOf?: { const?: string; title?: string; description?: string | null }[] | null;
  } | null;
}

export interface AcpElicitationSchema {
  type?: string;
  title?: string | null;
  description?: string | null;
  properties?: Record<string, AcpElicitationField>;
  required?: string[] | null;
}

export interface AcpRequestElicitation {
  sessionId?: string;
  toolCallId?: string | null;
  requestId?: string | number;
  mode?: string;
  message?: string;
  requestedSchema?: AcpElicitationSchema;
}

export type AcpElicitationResult =
  | { action: "accept"; content?: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

