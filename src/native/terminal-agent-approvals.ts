import type { PermissionOption, ToolActivity, ToolDecision, TranscriptItem } from "../../shared/agent-contract";
import { allowsOnce } from "./native-guards";
import {
  normalizeRulePrefix,
  type CommandRuleDecision,
  type CommandRuleMatch,
} from "../../shared/command-rules";
import { permissionOptionLabel } from "../../shared/permission-options";
import {
  bounded,
  callIdPart,
  record,
  resultText,
  string,
  toolRow,
  toolSummary,
  TranscriptRows,
  type Row,
} from "../../shared/omp-rpc/transcript-records";

export const APPROVAL_WAIT_SECONDS = 600;
export const DEFER_TO_TERMINAL_OPTION = "defer";

export const APPROVAL_OPTIONS: readonly PermissionOption[] = [
  { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
  { optionId: "reject_once", kind: "reject_once", name: "Reject" },
];

export interface HookChannel {
  reply(answer: string): void;
  readonly closed: boolean;
  onClose(listener: () => void): void;
}

export interface ApprovalOverlay {
  row: ToolActivity;
  afterId?: string;
  released?: boolean;
}

export type ReleaseReason = "ran" | "answered" | "stopped" | "closed" | "timeout" | "ended";

export interface TerminalCommandRules {
  decide(projectPath: string, toolName: string, command: string): Promise<CommandRuleMatch | undefined>;
  add(projectPath: string, prefix: string, decision: CommandRuleDecision): Promise<void>;
}

export type ApprovalDialect = "claude" | "codex";

interface Pending {
  toolId: string;
  sessionId: string;
  toolName: string;
  input: Row;
  channel: HookChannel;
  dialect: ApprovalDialect;
  at: number;
  timer: ReturnType<typeof setTimeout>;
}

interface RecentCall {
  callId: string;
  toolName: string;
  key: string;
  at: number;
  paired: boolean;
}

export interface TerminalApprovalsOptions {
  commandRules?: TerminalCommandRules;
  workspaceOf(sessionId: string): string | undefined;
  lastRowId(sessionId: string): string | undefined;
  changed(sessionId: string): void;
  waitMs?: number;
  now?: () => number;
}

const PAIRING_MS = 2 * 60_000;
const RECENT_CALLS = 32;
const OVERLAYS_KEPT = 64;
const FINAL_STATUSES: ReadonlySet<ToolActivity["status"]> = new Set(["completed", "failed", "denied", "cancelled"]);

function responseText(response: unknown): string {
  if (typeof response === "string") return response;
  const value = record(response);
  const streams = [value.stdout, value.stderr].filter(
    (text): text is string => typeof text === "string" && text.length > 0,
  );
  if (streams.length > 0) return streams.join("\n");
  return resultText(value.content ?? response);
}

export function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value as Row)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey((value as Row)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function approvalAnswer(
  decision: "allow" | "deny",
  comment?: string,
  dialect: ApprovalDialect = "claude",
): string {
  const declined = "The user declined this tool call in Peacock.";
  const deny =
    dialect === "codex"
      ? { behavior: "deny", message: comment || `${declined} Do not retry it; stop and wait for further instructions.` }
      : { behavior: "deny", message: comment || declined, interrupt: !comment };
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: decision === "allow" ? { behavior: "allow" } : deny,
    },
  });
}

export class TerminalApprovals {
  private readonly pending = new Map<string, Pending>();
  private readonly recent = new Map<string, RecentCall[]>();
  private readonly overlays = new Map<string, Map<string, ApprovalOverlay>>();
  private sequence = 0;
  private readonly now: () => number;
  private readonly options: TerminalApprovalsOptions;

  constructor(options: TerminalApprovalsOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  notePreToolUse(sessionId: string, payload: Row): void {
    const callId = string(payload.tool_use_id);
    const toolName = string(payload.tool_name);
    if (!callId || !toolName) return;
    const now = this.now();
    const calls = (this.recent.get(sessionId) ?? []).filter((call) => now - call.at < PAIRING_MS);
    calls.push({ callId, toolName, key: stableKey(payload.tool_input ?? {}), at: now, paired: false });
    this.recent.set(sessionId, calls.slice(-RECENT_CALLS));
  }

  notePostToolUse(sessionId: string, payload: Row): void {
    const callId = string(payload.tool_use_id);
    if (!callId) return;
    const toolId = `${sessionId}:${callIdPart(callId)}`;
    this.recent.set(
      sessionId,
      (this.recent.get(sessionId) ?? []).filter((call) => call.callId !== callId),
    );
    this.release(toolId, "ran");
    const overlay = this.overlays.get(sessionId)?.get(toolId);
    if (!overlay || !["approved", "completed"].includes(overlay.row.status)) return;
    const output = responseText(payload.tool_response);
    this.lay(sessionId, {
      ...overlay,
      row: { ...overlay.row, status: "completed", ...(output ? { output: bounded(output) } : {}) },
    });
  }

  async request(
    sessionId: string,
    payload: Row,
    channel: HookChannel,
    dialect: ApprovalDialect = "claude",
    onHeld?: () => void,
  ): Promise<void> {
    const toolName = string(payload.tool_name);
    if (!toolName) {
      channel.reply("");
      return;
    }
    const input = record(payload.tool_input);
    const { description: _reason, ...call } = input;
    const callId =
      string(payload.tool_use_id) ??
      this.pairedCall(sessionId, toolName, input) ??
      (dialect === "codex" ? this.pairedCall(sessionId, toolName, call) : undefined) ??
      `approval-${++this.sequence}`;
    const toolId = `${sessionId}:${callIdPart(callId)}`;
    this.release(toolId, "answered");
    const row = this.row(sessionId, toolId, toolName, input);
    const afterId = this.options.lastRowId(sessionId);
    const command = row.name === "bash" && typeof input.command === "string" ? input.command : undefined;
    const workspace = this.options.workspaceOf(sessionId);
    if (command !== undefined && workspace && this.options.commandRules) {
      let match: CommandRuleMatch | undefined;
      try {
        match = await this.options.commandRules.decide(workspace, "bash", command);
      } catch {
        match = undefined;
      }
      if (match) {
        channel.reply(approvalAnswer(match.decision === "allow" ? "allow" : "deny", undefined, dialect));
        this.lay(sessionId, {
          row: { ...row, status: match.decision === "allow" ? "approved" : "denied", autoDecision: match },
          ...(afterId ? { afterId } : {}),
        });
        return;
      }
    }
    if (channel.closed) return;
    const pending: Pending = {
      toolId,
      sessionId,
      toolName,
      input,
      channel,
      dialect,
      at: this.now(),
      timer: setTimeout(
        () => this.release(toolId, "timeout"),
        this.options.waitMs ?? APPROVAL_WAIT_SECONDS * 1000,
      ),
    };
    this.pending.set(toolId, pending);
    channel.onClose(() => this.release(toolId, "closed"));
    onHeld?.();
    this.lay(sessionId, {
      row: { ...row, status: "approval-required", permissionOptions: [...APPROVAL_OPTIONS] },
      ...(afterId ? { afterId } : {}),
    });
  }

  owns(toolId: string): boolean {
    return this.pending.has(toolId);
  }

  decisionInfo(
    toolId: string,
    decision: ToolDecision,
  ): { name: string; requiresConfirmation: boolean; once: boolean } {
    const { option } = this.choice(toolId, decision);
    const allows = option.kind.startsWith("allow");
    const label = permissionOptionLabel(option);
    return {
      name:
        decision.rule && allows
          ? `${label}\n"${decision.rule.prefix}"로 시작하는 명령은 이 프로젝트에서 앞으로 묻지 않고 허용합니다.`
          : label,
      requiresConfirmation: allows,
      once: allowsOnce(option, decision),
    };
  }

  async resolve(toolId: string, decision: ToolDecision): Promise<void> {
    const { pending, option } = this.choice(toolId, decision);
    const allows = option.kind.startsWith("allow");
    let ruleFailure: unknown;
    if (decision.rule) {
      try {
        const workspace = this.options.workspaceOf(pending.sessionId);
        const prefix = normalizeRulePrefix(decision.rule.prefix);
        if (!this.options.commandRules || !workspace)
          throw new Error("Command rules are unavailable for this session");
        if (this.row(pending.sessionId, toolId, pending.toolName, pending.input).name !== "bash")
          throw new Error("Command rules apply to bash calls only");
        if (!prefix) throw new Error("Command rule prefix is invalid");
        await this.options.commandRules.add(workspace, prefix, allows ? "allow" : "reject");
      } catch (error) {
        ruleFailure = error;
      }
    }
    if (this.pending.get(toolId) !== pending) throw new Error(`No pending permission for tool call ${toolId}`);
    this.pending.delete(toolId);
    clearTimeout(pending.timer);
    pending.channel.reply(approvalAnswer(allows ? "allow" : "deny", decision.comment, pending.dialect));
    const overlay = this.overlays.get(pending.sessionId)?.get(toolId);
    if (overlay) {
      const { permissionOptions: _options, ...row } = overlay.row;
      this.lay(pending.sessionId, { ...overlay, row: { ...row, status: allows ? "approved" : "denied" } });
    }
    if (ruleFailure) throw ruleFailure;
  }

  release(toolId: string, reason: ReleaseReason): void {
    const pending = this.pending.get(toolId);
    if (!pending) return;
    this.pending.delete(toolId);
    clearTimeout(pending.timer);
    pending.channel.reply("");
    const overlay = this.overlays.get(pending.sessionId)?.get(toolId);
    if (!overlay) return;
    const { permissionOptions: _options, ...row } = overlay.row;
    this.lay(pending.sessionId, {
      ...overlay,
      released: true,
      row: { ...row, status: reason === "ran" ? "completed" : "cancelled" },
    });
  }

  defer(toolId: string): void {
    const pending = this.pending.get(toolId);
    if (!pending) throw new Error(`No pending permission for tool call ${toolId}`);
    this.pending.delete(toolId);
    clearTimeout(pending.timer);
    pending.channel.reply("");
    this.overlays.get(pending.sessionId)?.delete(toolId);
    this.options.changed(pending.sessionId);
  }

  releaseSession(sessionId: string, reason: ReleaseReason, before = Number.POSITIVE_INFINITY): void {
    for (const pending of [...this.pending.values()])
      if (pending.sessionId === sessionId && pending.at <= before) this.release(pending.toolId, reason);
  }

  noteRows(sessionId: string, items: readonly TranscriptItem[]): void {
    const overlays = this.overlays.get(sessionId);
    if (!overlays?.size) return;
    let dropped = false;
    for (const item of items) {
      if (item.kind !== "tool" || !FINAL_STATUSES.has(item.status) || !overlays.has(item.id)) continue;
      this.release(item.id, "answered");
      overlays.delete(item.id);
      dropped = true;
    }
    if (dropped) this.options.changed(sessionId);
  }

  overlay(sessionId: string): ApprovalOverlay[] {
    return [...(this.overlays.get(sessionId)?.values() ?? [])];
  }

  hasPending(sessionId: string): boolean {
    for (const pending of this.pending.values()) if (pending.sessionId === sessionId) return true;
    return false;
  }

  forget(sessionId: string): void {
    this.releaseSession(sessionId, "ended");
    this.recent.delete(sessionId);
    this.overlays.delete(sessionId);
  }

  dispose(): void {
    for (const pending of [...this.pending.values()]) this.release(pending.toolId, "ended");
  }

  private choice(toolId: string, decision: ToolDecision): { pending: Pending; option: PermissionOption } {
    const pending = this.pending.get(toolId);
    if (!pending) throw new Error(`No pending permission for tool call ${toolId}`);
    const option = APPROVAL_OPTIONS.find((candidate) => candidate.optionId === decision.optionId);
    if (!option) throw new Error(`Unknown permission option ${decision.optionId}`);
    return { pending, option };
  }

  private pairedCall(sessionId: string, toolName: string, input: Row): string | undefined {
    const key = stableKey(input);
    const now = this.now();
    const calls = this.recent.get(sessionId) ?? [];
    for (let index = calls.length - 1; index >= 0; index -= 1) {
      const call = calls[index]!;
      if (call.paired || call.toolName !== toolName || call.key !== key || now - call.at >= PAIRING_MS) continue;
      call.paired = true;
      return call.callId;
    }
    return undefined;
  }

  private row(sessionId: string, toolId: string, toolName: string, input: Row): ToolActivity {
    return toolRow(
      new TranscriptRows(sessionId),
      toolId,
      toolName,
      input,
      toolSummary(toolName, input),
      new Date(this.now()).toISOString(),
    );
  }

  private lay(sessionId: string, overlay: ApprovalOverlay): void {
    const overlays = this.overlays.get(sessionId) ?? new Map<string, ApprovalOverlay>();
    overlays.delete(overlay.row.id);
    overlays.set(overlay.row.id, overlay);
    for (const [id, kept] of overlays) {
      if (overlays.size <= OVERLAYS_KEPT) break;
      if (!this.pending.has(id) && kept !== overlay) overlays.delete(id);
    }
    this.overlays.set(sessionId, overlays);
    this.options.changed(sessionId);
  }
}
