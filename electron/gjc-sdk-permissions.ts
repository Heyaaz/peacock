import {
  projectPathOf,
  type AgentControlPreferences,
  type AgentEvent,
  type AgentSession,
  type ToolActivity,
  type ToolDecision,
} from "../shared/agent-contract.js";
import {
  normalizeRulePrefix,
  type CommandRuleDecision,
  type CommandRuleMatch,
} from "../shared/command-rules.js";
import type { GjcSdkCli } from "./gjc-sdk-cli.js";
import { permissionOptionLabel } from "../shared/permission-options.js";
import type {
  GjcControllerOptions,
  PendingPermission,
  PermissionResponse,
  SessionUpdate,
} from "./gjc-sdk-model.js";
import { openRelay, type Relay, type RelayTransport } from "./gjc-sdk-relay.js";


const POLL_MS = 750;

export interface PermissionChannelHost {
  relayTransport(sessionId: string): RelayTransport;
  sessionActive(sessionId: string): boolean;
  requestPermission(request: PendingPermission["request"]): Promise<PermissionResponse>;
  dropPermission(toolCallId: string): void;
  autoDecide(sessionId: string, toolCall: PendingPermission["request"]["toolCall"]): Promise<CommandRuleMatch | undefined>;
  noteAutoDecision(
    sessionId: string,
    toolCall: PendingPermission["request"]["toolCall"],
    match: CommandRuleMatch,
  ): void;
}

interface ListedRequest {
  id: string;
  toolCall: PendingPermission["request"]["toolCall"];
  options: PendingPermission["request"]["options"];
}

interface Watch {
  relay?: Relay;
  timer?: ReturnType<typeof setInterval>;
  polling: boolean;
  shown: Map<string, string>;
}

export class PermissionChannels {
  private readonly watches = new Map<string, Watch>();

  constructor(
    private readonly host: PermissionChannelHost,
    private readonly pollMs = POLL_MS,
  ) {}

  watch(sessionId: string): void {
    if (!this.watches.has(sessionId)) this.watches.set(sessionId, { polling: false, shown: new Map() });
    this.sync(sessionId);
  }

  sync(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (!watch) return;
    if (this.host.sessionActive(sessionId) || watch.shown.size > 0) {
      watch.timer ??= setInterval(() => void this.poll(sessionId, watch), this.pollMs);
      return;
    }
    this.idle(watch);
  }

  forget(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (!watch) return;
    this.idle(watch);
    this.watches.delete(sessionId);
  }

  dispose(): void {
    for (const sessionId of [...this.watches.keys()]) this.forget(sessionId);
  }

  private idle(watch: Watch): void {
    if (watch.timer) clearInterval(watch.timer);
    watch.timer = undefined;
    watch.relay?.close();
    watch.relay = undefined;
  }

  private relayFor(sessionId: string, watch: Watch): Relay {
    watch.relay ??= openRelay(this.host.relayTransport(sessionId), sessionId);
    return watch.relay;
  }

  private async poll(sessionId: string, watch: Watch): Promise<void> {
    if (watch.polling) return;
    watch.polling = true;
    try {
      const relay = this.relayFor(sessionId, watch);
      await relay.ready;
      const listed = await relay.query("permission.requests.list");
      if (listed.enabled === false) await relay.control("permission.channel.set", { enabled: true });
      const requests = listedRequests(listed.requests);
      const listedIds = new Set(requests.map((request) => request.id));
      for (const request of requests) {
        if (watch.shown.has(request.id)) continue;
        watch.shown.set(request.id, request.toolCall.toolCallId);
        void this.ask(sessionId, watch, request);
      }
      for (const [id, toolCallId] of watch.shown) {
        if (listedIds.has(id)) continue;
        watch.shown.delete(id);
        this.host.dropPermission(toolCallId);
      }
    } catch {
      watch.relay?.close();
      watch.relay = undefined;
    } finally {
      watch.polling = false;
      if (this.watches.get(sessionId) === watch) this.sync(sessionId);
      else this.idle(watch);
    }
  }

  private async ask(sessionId: string, watch: Watch, request: ListedRequest): Promise<void> {
    if (await this.answerByRule(sessionId, watch, request)) return;
    if (!watch.shown.has(request.id)) return;
    const response = await this.host.requestPermission({
      sessionId,
      toolCall: request.toolCall,
      options: request.options,
    });
    const { outcome } = response;
    if (outcome.outcome !== "selected" || !outcome.optionId) return;
    try {
      await this.respond(sessionId, watch, request.id, outcome.optionId, response.comment);
    } catch {
    }
  }

  private async respond(
    sessionId: string,
    watch: Watch,
    requestId: string,
    optionId: string,
    comment?: string,
  ): Promise<void> {
    const relay = this.relayFor(sessionId, watch);
    await relay.ready;
    await relay.control("permission.respond", {
      sessionId,
      id: requestId,
      optionId,
      ...(comment ? { comment } : {}),
    });
  }

  private async answerByRule(sessionId: string, watch: Watch, request: ListedRequest): Promise<boolean> {
    let match: CommandRuleMatch | undefined;
    try {
      match = await this.host.autoDecide(sessionId, request.toolCall);
    } catch {
      return false;
    }
    if (!match) return false;
    const kind = match.decision === "allow" ? "allow_once" : "reject_once";
    const option = request.options.find((candidate) => candidate.kind === kind);
    if (!option) return false;
    try {
      await this.respond(
        sessionId,
        watch,
        request.id,
        option.optionId,
        match.decision === "reject" ? `프로젝트 규칙 "${match.prefix}"에 따라 거절했습니다` : undefined,
      );
    } catch {
      return false;
    }
    try {
      this.host.noteAutoDecision(sessionId, request.toolCall, match);
    } catch {
    }
    return true;
  }
}

const OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

function listedRequests(value: unknown): ListedRequest[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row): ListedRequest[] => {
    if (!row || typeof row !== "object") return [];
    const { id, toolCall, options } = row as Record<string, unknown>;
    const call = toolCall as Record<string, unknown> | undefined;
    const rawInput = call?.rawInput as Record<string, unknown> | null | undefined;
    if (typeof id !== "string" || typeof call?.toolCallId !== "string" || !Array.isArray(options)) return [];
    const offered = options.flatMap((option): ListedRequest["options"] => {
      const { optionId, name, kind } = (option ?? {}) as Record<string, unknown>;
      return typeof optionId === "string" && typeof name === "string" && OPTION_KINDS.has(kind as string)
        ? [{ optionId, name, kind: kind as ListedRequest["options"][number]["kind"] }]
        : [];
    });
    if (offered.length === 0) return [];
    return [{
      id,
      toolCall: {
        toolCallId: call.toolCallId,
        ...(typeof call.title === "string" ? { title: call.title } : {}),
        ...(typeof call.toolName === "string" ? { toolName: call.toolName } : {}),
        ...(typeof rawInput?.command === "string" ? { command: rawInput.command } : {}),
      },
      options: offered,
    }];
  });
}

export interface PermissionApprovalHost {
  readonly permissionHandling: AgentControlPreferences["permissionHandling"];
  readonly permissionModeApplied: Set<string>;
  readonly permissionChannels: PermissionChannels;
  readonly pendingPermissions: Map<string, PendingPermission>;
  readonly sessions: Map<string, AgentSession>;
  readonly emitEvent: (event: AgentEvent) => void;
  requireCli(): Promise<GjcSdkCli>;
  repoFor(sessionId: string): string;
  sdkOperations(sessionId: string, options?: { strict?: boolean }): Promise<Set<string>>;
  patchTool(toolId: string, patch: Partial<ToolActivity>): void;
  readonly commandRules?: GjcControllerOptions["commandRules"];
  findTool(sessionId: string, toolId: string): ToolActivity | undefined;
  upsertTool(
    sessionId: string,
    update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
  ): void;
}

export async function autoDecideToolCall(
  host: PermissionApprovalHost,
  sessionId: string,
  toolCall: PendingPermission["request"]["toolCall"],
): Promise<CommandRuleMatch | undefined> {
  const session = host.sessions.get(sessionId);
  if (!host.commandRules || !session || toolCall.toolName !== "bash" || toolCall.command === undefined)
    return undefined;
  return host.commandRules.decide(projectPathOf(session), toolCall.toolName, toolCall.command);
}

export function recordAutoDecision(
  host: PermissionApprovalHost,
  sessionId: string,
  toolCall: PendingPermission["request"]["toolCall"],
  match: CommandRuleMatch,
): void {
  const existing = host.findTool(sessionId, toolCall.toolCallId);
  if (!existing)
    host.upsertTool(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: toolCall.toolCallId,
      status: "pending",
      ...(toolCall.title ? { title: toolCall.title } : {}),
      ...(toolCall.command !== undefined ? { rawInput: { command: toolCall.command } } : {}),
    });
  const waiting = !existing || existing.status === "pending" || existing.status === "approval-required";
  host.patchTool(toolCall.toolCallId, {
    autoDecision: match,
    ...(waiting ? { status: match.decision === "allow" ? "approved" : "denied" } : {}),
  });
}

export async function applyPermissionMode(host: PermissionApprovalHost, sessionId: string): Promise<void> {
  if (host.permissionModeApplied.has(sessionId)) return;
  const allow =
    host.permissionHandling === "always-allow" ||
    host.permissionHandling === "auto";
  const cli = await host.requireCli();
  const repo = host.repoFor(sessionId);
  if (!allow && (await host.sdkOperations(sessionId)).has("permission.channel.set")) {
    await cli.rawControl(sessionId, "permission.channel.set", { enabled: true }, { repo });
    host.permissionChannels.watch(sessionId);
    markApprovalChannel(host, sessionId, true);
  } else {
    await cli.rawControl(
      sessionId,
      "permission_mode.set",
      { mode: allow ? "always-allow" : "deny" },
      { repo },
    );
    markApprovalChannel(host, sessionId, false);
  }
  host.permissionModeApplied.add(sessionId);
}

function markApprovalChannel(host: PermissionApprovalHost, sessionId: string, on: boolean): void {
  const session = host.sessions.get(sessionId);
  if (!session || Boolean(session.approvalChannel) === on) return;
  if (on) session.approvalChannel = true;
  else delete session.approvalChannel;
  host.emitEvent({ type: "session.updated", session: { ...session } });
}

export function toolDecisionInfo(
  host: PermissionApprovalHost,
  toolId: string,
  decision: ToolDecision,
): { name: string; requiresConfirmation: boolean } {
  const option = permissionOption(host, toolId, decision);
  const allows = option.kind.startsWith("allow");
  const label = permissionOptionLabel(option);
  return {
    name:
      decision.rule && allows
        ? `${label}\n"${decision.rule.prefix}"로 시작하는 명령은 이 프로젝트에서 앞으로 묻지 않고 허용합니다.`
        : label,
    requiresConfirmation: allows,
  };
}

function permissionOption(host: PermissionApprovalHost, toolId: string, decision: ToolDecision) {
  const pending = host.pendingPermissions.get(toolId);
  if (!pending)
    throw new Error(`No pending permission for tool call ${toolId}`);
  const option = pending.request.options.find(
    (candidate) => candidate.optionId === decision.optionId,
  );
  if (!option)
    throw new Error(`Unknown permission option ${decision.optionId}`);
  return option;
}

export async function resolveToolCall(
  host: PermissionApprovalHost,
  toolId: string,
  decision: ToolDecision,
): Promise<void> {
  const pending = host.pendingPermissions.get(toolId)!;
  const option = permissionOption(host, toolId, decision);
  const allows = option.kind.startsWith("allow");
  let ruleFailure: unknown;
  if (decision.rule) {
    try {
      await saveRule(host, pending, decision.rule.prefix, allows ? "allow" : "reject");
    } catch (error) {
      ruleFailure = error;
    }
  }
  if (host.pendingPermissions.get(toolId) !== pending)
    throw new Error(`No pending permission for tool call ${toolId}`);
  host.pendingPermissions.delete(toolId);
  pending.resolve({
    outcome: { outcome: "selected", optionId: option.optionId },
    ...(decision.comment ? { comment: decision.comment } : {}),
  });
  host.patchTool(toolId, { status: allows ? "approved" : "denied" });
  if (ruleFailure) throw ruleFailure;
}

async function saveRule(
  host: PermissionApprovalHost,
  pending: PendingPermission,
  prefix: string,
  decision: CommandRuleDecision,
): Promise<void> {
  const session = host.sessions.get(pending.request.sessionId);
  if (!host.commandRules || !session) throw new Error("Command rules are unavailable for this session");
  if (pending.request.toolCall.toolName !== "bash") throw new Error("Command rules apply to bash calls only");
  if (!normalizeRulePrefix(prefix)) throw new Error("Command rule prefix is invalid");
  await host.commandRules.add(projectPathOf(session), prefix, decision);
}

export function cancelPermissionsForSession(host: PermissionApprovalHost, sessionId: string): void {
  for (const [toolId, pending] of host.pendingPermissions) {
    if (pending.request.sessionId !== sessionId) continue;
    pending.resolve({ outcome: { outcome: "cancelled" } });
    host.pendingPermissions.delete(toolId);
  }
}
