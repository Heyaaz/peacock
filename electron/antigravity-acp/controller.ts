import { spawn as spawnChild, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type {
  AgentCommand,
  AgentConfigOption,
  AgentEvent,
  AgentSession,
  BackendConnection,
  ChatMessage,
  CreateSessionInput,
  DiffSnapshot,
  GitStatusSnapshot,
  GoalSnapshot,
  MessageDelivery,
  NoticeActivity,
  PlanActivity,
  QueuedMessage,
  QuestionActivity,
  QuestionSubmission,
  SessionStatus,
  ThoughtActivity,
  ToolActivity,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  SessionLiveStatus,
  TodoSnapshotPhase,
  WorkspaceFileIndex,
} from "../../shared/agent-contract.js";
import { agentCatalogEntry } from "../../shared/agent-catalog.js";
import { launchOptions } from "../../shared/agent-launch.js";
import { isDefaultSessionTitle } from "../../shared/session-title.js";
import { normalizeRulePrefix, type CommandRuleDecision, type CommandRuleMatch } from "../../shared/command-rules.js";
import { selectTranscriptPage } from "../../shared/transcript-page.js";
import type { AgentAvailability } from "../../shared/terminal-ipc.js";
import { AgentUnsupportedError, type AgentRuntimeController } from "../agent-host.js";
import type { ResolvedMessageInput } from "../gjc-sdk-model.js";
import { recentLabel, timestampMs } from "../gjc-sdk-model.js";
import { clockLabel } from "../herdr-core/transcript/transcript-records.js";
import { workspaceDiff } from "../herdr-core/workspace-diff.js";
import {
  commitChanges,
  getGitStatus,
  pushChanges,
  sessionWorktreePath,
  stageFiles,
  unstageFiles,
  type GitScope,
} from "../gjc-sdk-git.js";
import { createSessionWorktree, discardSessionWorktree, type GitRunner, type PrepareWorktree } from "../worktree-service.js";
import { validDirectory } from "../settings-store.js";
import { WorkspaceFileLister, resolveWorkspaceFile } from "../workspace-files.js";
import { AcpClient, AcpError, type AcpProcess } from "./acp-client.js";
import {
  ACP_PROTOCOL_VERSION,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpElicitationField,
  type AcpElicitationResult,
  type AcpElicitationSchema,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpNewSessionResult,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPromptResponse,
  type AcpRequestElicitation,
  type AcpRequestPermissionRequest,
  type AcpSessionNotification,
  type AcpSessionUpdate,
  type AcpToolCallContent,
} from "./acp-types.js";
import { ANTIGRAVITY_ACP_SESSION_PREFIX, type AntigravityAcpSessionRecord, type AntigravityAcpSessionStore } from "./session-store.js";

export interface AntigravityAcpControllerOptions {
  store: AntigravityAcpSessionStore;
  detect(): Promise<AgentAvailability>;
  /** The environment `agy acp` runs with: the allow-listed variables and the login shell's PATH. */
  environment(): Promise<Record<string, string>>;
  spawn?(command: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): AcpProcess;
  emit(event: AgentEvent): void;
  claim?(sessionId: string): void;
  log?(message: string, error?: unknown): void;
  prepareWorktree?: PrepareWorktree;
  git?: GitRunner;
  commandRules?: {
    decide(projectPath: string, toolName: string, command: string): Promise<CommandRuleMatch | undefined>;
    add(projectPath: string, prefix: string, decision: CommandRuleDecision): Promise<void>;
  };
}

interface PendingApproval {
  toolId: string;
  sessionId: string;
  toolName: string;
  command?: string;
  options: AcpPermissionOption[];
  resolve(response: { outcome: AcpPermissionOutcome }): void;
}

/** One field of an `elicitation/create` form, shown as a question card. */
interface PendingAskField {
  cardId: string;
  field: AcpElicitationField;
  value?: unknown;
}

/** A question form the agent is waiting on; answered field by field from the cards. */
interface PendingAsk {
  key: string;
  fields: Map<string, PendingAskField>;
  resolve(result: AcpElicitationResult): void;
}

interface AcpTerminal {
  child: ChildProcessByStdio<null, Readable, Readable>;
  output: string;
  truncated: boolean;
  limit: number;
  exit?: { exitCode: number | null; signal: string | null };
  waiters: (() => void)[];
}

interface AcpChat {
  record: AntigravityAcpSessionRecord;
  client?: AcpClient;
  starting?: Promise<AcpClient>;
  acpSessionId?: string;
  items: TranscriptItem[];
  messages: Map<string, ChatMessage>;
  thoughts: Map<string, ThoughtActivity>;
  tools: Map<string, ToolActivity>;
  configs: AcpConfigOption[];
  env: Record<string, string>;
  mode?: string;
  usage?: { used: number; size: number };
  commands: AgentCommand[];
  revision: number;
  replaying: boolean;
  working: boolean;
  /** `session/prompt` requests in flight for the open turn: the main prompt and any steers. */
  activePrompts: number;
  /** The main prompt's outcome; a steer finishing later must not decide the turn's status. */
  turnOutcome?: TurnOutcome;
  /**
   * Steers sent into the open turn that agy has not visibly taken up yet. agy says
   * nothing when it reads one, so its user row waits for the agent's next step;
   * until then the composer shows it as waiting.
   */
  unreadSteers: ResolvedMessageInput[];
  cancelRequested: boolean;
  turnStartedAt?: number;
  activity?: string;
  turnSeq: number;
  currentAssistant?: string;
  currentThought?: string;
  streamingMessages: Set<string>;
  streamingThoughts: Set<string>;
  pending: Map<string, PendingApproval>;
  queued: ResolvedMessageInput[];
  /** Question forms the agent is waiting on, by its request id. */
  elicit: Map<string, PendingAsk>;
  /** Card ids for question forms, monotonic so a form's id is always a valid gate id. */
  askSeq: number;
  /** The running turn was interrupted on purpose, so its end is not a failure. */
  interrupted?: boolean;
  /** The agent wrote assistant text during this turn (a final message is not missing). */
  turnSpoke: boolean;
  plan?: PlanActivity;
  terminals: Map<string, AcpTerminal>;
}

const EMPTY_PAGE: TranscriptPage = { items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] };
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The composer's running-turn choice, carried as the message's leading command. */
const SUBMISSION_COMMAND = /^\/(steer|queue)(?:\s+|$)/u;

/** Splits the composer's `/steer` or `/queue` command off the text the agent should read. */
function submissionOf(input: ResolvedMessageInput): {
  input: ResolvedMessageInput;
  mode?: "steer" | "queue";
} {
  const text = input.text.trim();
  const match = SUBMISSION_COMMAND.exec(text);
  if (!match) return { input };
  return {
    input: { ...input, text: text.slice(match[0].length).trim() },
    mode: match[1] === "steer" ? "steer" : "queue",
  };
}

/** The follow-up queue as the window lists it, with the same labels a sent message gets. */
function queuedRows(queue: readonly ResolvedMessageInput[]): QueuedMessage[] {
  return queue.map((input, index) => {
    const text =
      input.text.trim() ||
      (input.images.length > 0 ? `[${input.images.length} images]` : `[${input.files.length} files]`);
    return { id: `followUp-${index}`, text, mode: "followUp", label: text };
  });
}

/** The labelled choices an elicitation field offers, with the value behind each label. */
function elicitationChoices(field: AcpElicitationField): { label: string; value: string }[] {
  if (field.type === "boolean")
    return [
      { label: "Yes", value: "true" },
      { label: "No", value: "false" },
    ];
  const source = field.type === "array" ? field.items : field;
  if (!source) return [];
  if (Array.isArray(source.oneOf))
    return source.oneOf.flatMap((option) =>
      typeof option?.const === "string"
        ? [{ label: option.title?.trim() || option.const, value: option.const }]
        : [],
    );
  if (Array.isArray(source.enum))
    return source.enum.flatMap((value) => (typeof value === "string" ? [{ label: value, value }] : []));
  return [];
}

/** The card text for one form field: the form's message, the field's description, then its title. */
function elicitationQuestion(message: string, name: string, field: AcpElicitationField): string {
  const title = field.title?.trim() || name;
  const description = field.description?.trim();
  return [message, ...(description ? [description] : []), ...(title === message ? [] : [title])].join("\n");
}

/** One field's answer as the form takes it, from the card's selection or free text. */
function elicitationAnswer(
  field: AcpElicitationField,
  submission: QuestionSubmission,
): { value: unknown; summary: string } | { error: string } {
  const custom = submission.custom?.trim();
  const selected = submission.selected ?? [];
  const choices = elicitationChoices(field);
  const valueOf = (label: string): string => choices.find((choice) => choice.label === label)?.value ?? label;
  const summary = custom || selected.join(", ");
  if (field.type === "array") {
    const values = custom ? [custom] : selected.map(valueOf);
    return values.length > 0 ? { value: values, summary } : { error: "하나를 골라 주세요" };
  }
  const raw = custom ?? (selected.length > 0 ? valueOf(selected[0]!) : undefined);
  if (raw === undefined || raw === "") return { error: "답을 입력해 주세요" };
  if (field.type === "boolean") {
    if (raw === "true" || /^(yes|y|예)$/iu.test(raw)) return { value: true, summary };
    if (raw === "false" || /^(no|n|아니요)$/iu.test(raw)) return { value: false, summary };
    return { error: "예 또는 아니오를 골라 주세요" };
  }
  if (field.type === "number" || field.type === "integer") {
    const number = Number(raw);
    if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number)))
      return { error: "답을 숫자로 입력해 주세요" };
    return { value: number, summary };
  }
  return { value: raw, summary };
}

/** How the window reports a finished turn: a clean end, a stop that needs attention, or an error. */
interface TurnOutcome {
  failed: boolean;
  /** `setStatus` activity: `completed` pings as done, `message` as a new reply, none for a user stop. */
  activity?: "completed" | "failed" | "message";
  notice?: string;
  tone?: NoticeActivity["tone"];
}

const TURN_ENDED: TurnOutcome = { failed: false, activity: "completed" };

/**
 * ACP's stop reasons, as the window shows them. `end_turn` is the agent deciding
 * it is done; the limits mean the work may not be, and saying "completed" there
 * would hide that from the user.
 */
function turnOutcome(reason: string): TurnOutcome {
  switch (reason) {
    case "end_turn":
      return TURN_ENDED;
    case "cancelled":
      // The user's own stop: no ping, and not a failure.
      return { failed: false };
    case "max_tokens":
      return {
        failed: false,
        activity: "message",
        notice: "응답이 토큰 한도에서 끊겼습니다. 이어서 진행하려면 메시지를 보내세요.",
        tone: "warning",
      };
    case "max_turn_requests":
      return {
        failed: false,
        activity: "message",
        notice: "한 턴에 허용된 요청 수를 다 써서 작업이 중간에 멈췄습니다. 이어서 진행하려면 메시지를 보내세요.",
        tone: "warning",
      };
    case "refusal":
      return {
        failed: true,
        activity: "failed",
        notice: "모델이 이 턴을 거부했습니다. 요청을 바꿔 다시 보내 주세요.",
        tone: "warning",
      };
    default:
      return {
        failed: false,
        activity: "message",
        notice: `에이전트가 턴을 마쳤습니다: ${reason || "사유 없음"}`,
        tone: "neutral",
      };
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toolStatus(value: string | null | undefined): ToolActivity["status"] {
  switch (value) {
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

function commandOf(rawInput: unknown): string | undefined {
  const input = record(rawInput);
  const command =
    text(input.command) ?? text(input.cmd) ?? text(input.commandLine) ?? text(input.CommandLine) ?? text(input.command_line);
  return command?.trim() || undefined;
}

function outputOf(content: AcpToolCallContent[] | null | undefined): { output?: string; diff?: string; path?: string } {
  if (!Array.isArray(content)) return {};
  const outputs: string[] = [];
  let diff: string | undefined;
  let file: string | undefined;
  for (const entry of content) {
    if (entry.type === "content" && entry.content.type === "text") outputs.push(entry.content.text);
    else if (entry.type === "diff") {
      file ??= entry.path;
      diff ??= unifiedDiff(entry.path, entry.oldText ?? "", entry.newText);
    }
  }
  return {
    ...(outputs.length > 0 ? { output: outputs.join("\n") } : {}),
    ...(diff ? { diff } : {}),
    ...(file ? { path: file } : {}),
  };
}

function unifiedDiff(file: string, before: string, after: string): string {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const body = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return [`--- a/${file}`, `+++ b/${file}`, "@@", ...body].join("\n");
}

function planPhases(entries: readonly { content: string; status: "pending" | "in_progress" | "completed" }[] | undefined): TodoSnapshotPhase[] {
  if (!entries || entries.length === 0) return [];
  return [{ tasks: entries.map((entry) => ({ content: entry.content, status: entry.status })) }];
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

function configOptionValues(option: AcpConfigOption): string[] {
  return (option.options ?? []).flatMap((value) =>
    "group" in value ? value.options.map((entry) => entry.value) : [value.value],
  );
}

/** The highest offered effort at or below the request, else the lowest offered. */
function nearestEffort(requested: string, offered: readonly string[]): string | undefined {
  if (offered.includes(requested)) return requested;
  const rank = EFFORT_ORDER.indexOf(requested);
  if (rank < 0) return offered[0];
  const lower = offered.filter((value) => {
    const at = EFFORT_ORDER.indexOf(value);
    return at >= 0 && at < rank;
  });
  return lower.at(-1) ?? offered[0];
}

function configValue(options: AcpConfigOption[], category: string): string | undefined {
  const option = options.find((entry) => entry.category === category || entry.id === category);
  return option && typeof option.currentValue === "string" ? option.currentValue : undefined;
}

function configName(options: AcpConfigOption[], category: string): string | undefined {
  const option = options.find((entry) => entry.category === category || entry.id === category);
  if (!option || typeof option.currentValue !== "string") return undefined;
  const values = option.options ?? [];
  for (const value of values) {
    if ("group" in value) {
      const found = value.options.find((entry) => entry.value === option.currentValue);
      if (found) return found.name;
    } else if (value.value === option.currentValue) return value.name;
  }
  return option.currentValue;
}

function toAgentConfigOption(option: AcpConfigOption): AgentConfigOption {
  const values = option.options ?? [];
  return {
    id: option.id,
    name: option.name,
    ...(option.category ? { category: option.category } : {}),
    type: option.type,
    currentValue: option.currentValue,
    ...(option.type === "select"
      ? {
          options: values.flatMap((value) =>
            "group" in value
              ? value.options.map((entry) => ({ value: entry.value, name: entry.name, group: value.name }))
              : [{ value: value.value, name: value.name }],
          ),
        }
      : {}),
  };
}

/** A permission card's answer, resolved when the window or phone chooses one. */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Antigravity chats driven over the Antigravity CLI's ACP server (`agy acp`), as a
 * runtime next to GJC and herdr.
 *
 * A session is a Gajae id (`agy-<uuid>`) with the folder it works in and, once
 * `agy` has started for it, the agent's ACP session id. One `agy acp` process per
 * chat starts when the chat is opened or sent to and ends with the app; opening
 * the chat again loads its history with `session/load`. The agent's own session
 * file is its history; this controller keeps the rows of the current process and
 * replaces them when the agent replays history on load.
 */
export class AntigravityAcpController implements AgentRuntimeController {
  private readonly statuses = new Map<string, SessionStatus>();
  private readonly unread = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly chats = new Map<string, AcpChat>();
  private readonly workspaceFiles = new WorkspaceFileLister();
  private disposed = false;
  private readonly log: (message: string, error?: unknown) => void;

  constructor(private readonly options: AntigravityAcpControllerOptions) {
    this.log = options.log ?? ((message, error) => console.error(`antigravity acp: ${message}`, error ?? ""));
  }

  // ---- AgentHost

  async getConnection(): Promise<BackendConnection> {
    return { state: "connected", backend: "antigravity-acp", label: "Antigravity", detail: "ACP", workspace: "" };
  }

  reconnect(): Promise<BackendConnection> {
    return this.getConnection();
  }

  listSessions(): Promise<AgentSession[]> {
    return Promise.resolve(this.rows());
  }

  rows(): AgentSession[] {
    return this.options.store.list().map((record) => this.row(record));
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    if ((input.agentKind ?? "antigravity") !== "antigravity") throw new Error("An Antigravity chat runs Antigravity");
    if (!validDirectory(input.workspace)) throw new Error("Workspace must be an existing folder");
    const launch = launchOptions("antigravity", input.launch);
    const agent = await this.options.detect();
    if (!agent.installed) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    const made =
      input.isolation === "worktree"
        ? await createSessionWorktree({
            workspace: input.workspace,
            ...(input.worktreeBranch ? { branch: input.worktreeBranch } : {}),
            ...(this.options.prepareWorktree ? { prepare: this.options.prepareWorktree } : {}),
            ...(this.options.git ? { git: this.options.git } : {}),
          })
        : undefined;
    let created: AntigravityAcpSessionRecord;
    try {
      created = this.options.store.create({
        title: input.title?.trim() || path.basename(input.workspace) || "Antigravity",
        workspace: made?.worktree.path ?? input.workspace,
        ...(launch ? { launch } : {}),
        ...(made ? { worktree: made.worktree } : {}),
      });
    } catch (error) {
      if (made) await discardSessionWorktree(made, this.options.git);
      throw error;
    }
    this.options.claim?.(created.id);
    const session = this.row(created);
    this.options.emit({ type: "session.created", session });
    return made?.setup ? { ...session, worktreeSetup: made.setup } : session;
  }

  renameSession(sessionId: string, title: string): Promise<void> {
    this.options.store.rename(sessionId, title);
    this.emitUpdated(sessionId);
    return Promise.resolve();
  }

  sessionTitle(sessionId: string): string | undefined {
    return this.options.store.get(sessionId)?.title;
  }

  hideSession(sessionId: string): void {
    void this.deleteSession(sessionId).catch((error: unknown) => this.log(`could not hide ${sessionId}`, error));
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.options.store.get(sessionId)) return;
    this.stopProcess(sessionId);
    this.options.store.delete(sessionId);
    this.forget(sessionId);
    this.options.emit({ type: "session.deleted", sessionId });
  }

  async getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    return this.chatItems(sessionId);
  }

  async getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    if (!this.options.store.get(sessionId)) return EMPTY_PAGE;
    return selectTranscriptPage(this.chatItems(sessionId), request);
  }

  async getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    return { kind: "full", items: this.chatItems(sessionId) };
  }

  async getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    const revision = this.chats.get(sessionId)?.revision;
    return revision === undefined || revision === 0 ? undefined : String(revision);
  }

  watchTranscripts(): void {}

  async refreshSessionContext(sessionId: string): Promise<void> {
    if (!this.options.store.get(sessionId)) return;
    await this.ensureProcess(sessionId);
    this.emitConfig(sessionId);
    this.emitCommands(sessionId);
  }

  async sendMessage(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    const submission = submissionOf(input);
    return this.deliver(sessionId, submission.input, submission.mode);
  }

  async steerSession(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    return this.deliver(sessionId, submissionOf(input).input, "steer");
  }

  async queueFollowUp(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    return this.deliver(sessionId, submissionOf(input).input, "queue");
  }

  async listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    const chat = this.chats.get(sessionId);
    if (!chat) return [];
    return queuedRows(chat.queued);
  }

  /** Delivers the queue now: the running turn is cancelled and its first message opens the next one. */
  async flushQueuedNow(sessionId: string): Promise<boolean> {
    const chat = this.chats.get(sessionId);
    if (!chat || !chat.working) return false;
    // A steer agy has not taken up yet goes first: the cancel takes its in-flight
    // prompt down with the turn, and it opens the next turn instead.
    if (chat.unreadSteers.length > 0) chat.queued.unshift(...chat.unreadSteers.splice(0));
    if (chat.queued.length === 0) return false;
    chat.cancelRequested = false;
    this.stopCurrentTurn(chat);
    return true;
  }

  private async deliver(
    sessionId: string,
    input: ResolvedMessageInput,
    mode?: "steer" | "queue",
  ): Promise<MessageDelivery> {
    const chat = this.chatFor(sessionId);
    const body = input.text.trim();
    if (!body && input.images.length === 0 && input.files.length === 0) throw new Error("The message is empty");
    const message: ResolvedMessageInput = { ...input, text: body };
    const client = await this.ensureProcess(sessionId);
    if (chat.working && mode === "steer") {
      const prompt = await this.promptBlocks(chat, message);
      // Read before the running-turn check below would steer a turn that ended
      // during the read; this one opens the next turn instead.
      if (chat.working) {
        // agy forwards a second `session/prompt` into the turn that is running,
        // which is its steer: the turn keeps its work and takes the new instruction.
        // Its user row waits until agy takes it up, so a steer still waiting for the
        // next step does not look like it already landed.
        chat.unreadSteers.push(message);
        void this.steerPrompt(chat, client, prompt);
        return "steer";
      }
      this.appendUser(chat, message);
      void this.runPrompt(sessionId, client, prompt);
      return "prompt";
    }
    if (chat.working) {
      // The next message waits for this turn, rather than being dropped while
      // the composer can still send it.
      chat.queued.push(message);
      return "prompt";
    }
    const prompt = await this.promptBlocks(chat, message);
    this.appendUser(chat, message);
    void this.runPrompt(sessionId, client, prompt);
    return "prompt";
  }

  /** Sends a steer into the running turn; the turn ends when this and the main prompt both answer. */
  private async steerPrompt(chat: AcpChat, client: AcpClient, prompt: AcpContentBlock[]): Promise<void> {
    if (!chat.acpSessionId) return;
    chat.activePrompts += 1;
    try {
      await client.request("session/prompt", { sessionId: chat.acpSessionId, prompt }, 0);
    } catch (error) {
      if (!chat.cancelRequested && !chat.interrupted)
        this.addNotice(chat, "Antigravity", error instanceof Error ? error.message : String(error), "warning");
    } finally {
      chat.activePrompts = Math.max(0, chat.activePrompts - 1);
      if (chat.activePrompts === 0) await this.finishTurn(chat.record.id, chat, client);
    }
  }

  async cancelRun(sessionId: string): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    chat.queued = [];
    chat.cancelRequested = true;
    // A cancelled turn must not leave the commands it started running.
    this.stopCurrentTurn(chat);
    if (!chat.client || chat.client.exited || !chat.acpSessionId) return;
    this.setStatus(sessionId, "idle");
  }

  /** Cancels the running prompt: its approvals, questions and terminals close first, then the agent is told. */
  private stopCurrentTurn(chat: AcpChat): void {
    chat.interrupted = true;
    this.settleTurnDependents(chat);
    this.stopTerminals(chat);
    if (!chat.client || chat.client.exited || !chat.acpSessionId) return;
    chat.client.notify("session/cancel", { sessionId: chat.acpSessionId });
  }

  /** Closes approvals and question forms that belonged to a turn which is over. */
  private settleTurnDependents(chat: AcpChat): void {
    for (const pending of chat.pending.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.updateTool(chat, pending.toolId, (tool) => ({ ...tool, status: "cancelled" }));
    }
    chat.pending.clear();
    this.cancelQuestions(chat);
  }

  /** Answers every open question form as cancelled and settles its cards. */
  private cancelQuestions(chat: AcpChat): void {
    if (chat.elicit.size === 0) return;
    for (const ask of [...chat.elicit.values()]) {
      ask.resolve({ action: "cancel" });
      for (const field of ask.fields.values())
        this.updateQuestion(chat, field.cardId, (row) => ({
          ...row,
          status: "cancelled",
          answerable: false,
        }));
    }
    chat.elicit.clear();
  }

  async markSessionRead(sessionId: string): Promise<void> {
    if (!this.unread.delete(sessionId)) return;
    this.emitUpdated(sessionId);
  }

  // ---- questions

  async listPendingQuestions(sessionId: string): Promise<QuestionActivity[]> {
    const chat = this.chats.get(sessionId);
    if (!chat) return [];
    return chat.items.filter(
      (item): item is QuestionActivity =>
        item.kind === "question" && item.answerable && (item.status === "pending" || item.status === "rejected"),
    );
  }

  async answerQuestion(sessionId: string, gateId: string, submission: QuestionSubmission): Promise<void> {
    const chat = this.chatFor(sessionId);
    const ask = [...chat.elicit.values()].find((entry) =>
      [...entry.fields.values()].some((field) => field.cardId === gateId),
    );
    const field = ask && [...ask.fields.values()].find((entry) => entry.cardId === gateId);
    if (!ask || !field) throw new Error("This question is no longer waiting for an answer");
    const answer = elicitationAnswer(field.field, submission);
    if ("error" in answer) {
      this.updateQuestion(chat, gateId, (row) => ({ ...row, status: "rejected", error: answer.error }));
      return;
    }
    field.value = answer.value;
    this.updateQuestion(chat, gateId, (row) => ({ ...row, status: "answered", answerSummary: answer.summary }));
    if ([...ask.fields.values()].some((entry) => entry.value === undefined)) return;
    chat.elicit.delete(ask.key);
    const content = Object.fromEntries(
      [...ask.fields].filter(([, entry]) => entry.value !== undefined).map(([name, entry]) => [name, entry.value]),
    );
    ask.resolve({ action: "accept", content });
    this.setStatus(sessionId, chat.working ? "running" : "idle");
  }

  /** Antigravity has no goal mode; the answer keeps the window's goal poll settled. */
  getGoal(_sessionId: string): Promise<GoalSnapshot> {
    return Promise.resolve({ enabled: false, completed: 0, total: 0 });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const sessionId of [...this.chats.keys()]) this.stopProcess(sessionId);
  }

  // ---- approvals and git

  sessionOfTool(toolId: string): string | undefined {
    const match = new RegExp(`^(${ANTIGRAVITY_ACP_SESSION_PREFIX}[0-9a-f-]{36}):`, "u").exec(toolId);
    return match?.[1] !== undefined && this.options.store.get(match[1]) !== undefined ? match[1] : undefined;
  }

  toolDecisionInfo(toolId: string, decision: ToolDecision): { name: string; requiresConfirmation: boolean } {
    const pending = this.findApproval(toolId);
    const option = pending?.options.find((entry) => entry.optionId === decision.optionId);
    return { name: option?.name ?? toolId, requiresConfirmation: option ? option.kind.startsWith("allow") : false };
  }

  async resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    const pending = this.findApproval(toolId);
    if (!pending) throw new Error(`No pending permission for tool call ${toolId}`);
    const option = pending.options.find((entry) => entry.optionId === decision.optionId);
    if (!option) throw new Error(`Unknown permission option ${decision.optionId}`);
    const chat = this.chatFor(pending.sessionId);
    if (chat.pending.get(toolId) !== pending) throw new Error(`No pending permission for tool call ${toolId}`);
    let ruleFailure: unknown;
    if (decision.rule) {
      try {
        const prefix = normalizeRulePrefix(decision.rule.prefix);
        if (!this.options.commandRules || !prefix) throw new Error("Command rules are unavailable for this session");
        await this.options.commandRules.add(chat.record.workspace, prefix, option.kind.startsWith("allow") ? "allow" : "reject");
      } catch (error) {
        ruleFailure = error;
      }
    }
    chat.pending.delete(toolId);
    pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    this.updateTool(chat, toolId, (tool) => ({
      ...withoutOptions(tool),
      status: option.kind.startsWith("allow") ? "approved" : "denied",
    }));
    this.setStatus(pending.sessionId, chat.pending.size > 0 ? "waiting" : "running");
    if (ruleFailure) throw ruleFailure;
  }

  async getDiff(sessionId: string): Promise<DiffSnapshot> {
    const chat = this.chatFor(sessionId);
    return workspaceDiff(sessionId, chat.record.workspace);
  }

  private gitScope(sessionId: string): GitScope {
    const chat = this.chatFor(sessionId);
    return {
      workspace: chat.record.workspace,
      sessions: new Map([[sessionId, this.row(chat.record)]]),
      sessionCwds: new Map([[sessionId, chat.record.workspace]]),
    };
  }

  getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return getGitStatus(this.gitScope(sessionId), sessionId);
  }

  stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return stageFiles(this.gitScope(sessionId), sessionId, paths);
  }

  unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return unstageFiles(this.gitScope(sessionId), sessionId, paths);
  }

  commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot> {
    return commitChanges(this.gitScope(sessionId), sessionId, message);
  }

  pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    return pushChanges(this.gitScope(sessionId), sessionId);
  }

  async sessionWorktreePath(sessionId: string): Promise<string | undefined> {
    return sessionWorktreePath(this.gitScope(sessionId), sessionId);
  }

  /** The folder's files, for the composer's `@` palette. */
  listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex> {
    return this.workspaceFiles.list(this.chatFor(sessionId).record.workspace);
  }

  /** The real file an `@` mention names; refused when it points outside the workspace. */
  resolveWorkspaceFile(sessionId: string, relativePath: string): Promise<string> {
    return resolveWorkspaceFile(this.chatFor(sessionId).record.workspace, relativePath);
  }

  // ---- model, effort and mode

  async setSessionConfig(sessionId: string, configId: string, value: string): Promise<void> {
    const client = await this.ensureProcess(sessionId);
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) throw new Error("Antigravity has not opened this chat yet");
    const result = await client.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
      sessionId: chat.acpSessionId,
      configId,
      value,
    });
    if (Array.isArray(result?.configOptions)) chat.configs = result.configOptions;
    this.emitConfig(sessionId);
    this.bump(sessionId);
    this.emitUpdated(sessionId);
  }

  async cycleThinking(sessionId: string): Promise<string | undefined> {
    const chat = this.chatFor(sessionId);
    const option = chat.configs.find((entry) => entry.category === "thought_level" || entry.id === "thinking");
    if (!option || option.type !== "select") throw new AgentUnsupportedError("the thinking setting", sessionId);
    const values = (option.options ?? []).flatMap((value) => ("group" in value ? value.options : [value]));
    const current = typeof option.currentValue === "string" ? option.currentValue : undefined;
    const at = values.findIndex((value) => value.value === current);
    const next = values[(at + 1) % Math.max(values.length, 1)]?.value;
    if (!next) return current;
    await this.setSessionConfig(sessionId, option.id, next);
    return next;
  }

  /** `/compact` is the CLI's own command; the agent compacts its own context. */
  async compactSession(sessionId: string): Promise<void> {
    await this.deliver(sessionId, { text: "/compact", images: [], files: [] }, "steer");
  }

  // ---- process and ACP methods

  private async ensureProcess(sessionId: string): Promise<AcpClient> {
    const chat = this.chatFor(sessionId);
    if (chat.client && !chat.client.exited) return chat.client;
    if (chat.starting) return chat.starting;
    chat.starting = this.startProcess(sessionId).finally(() => {
      chat.starting = undefined;
    });
    return chat.starting;
  }

  private async startProcess(sessionId: string): Promise<AcpClient> {
    const chat = this.chatFor(sessionId);
    const agent = await this.options.detect();
    if (!agent.installed || !agent.binary) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    const env = await this.options.environment();
    chat.env = env;
    const child = (this.options.spawn ?? defaultSpawn)(agent.binary, ["acp"], { cwd: chat.record.workspace, env });
    const client = new AcpClient(child, {
      log: (message, error) => this.log(`${sessionId}: ${message}`, error),
      onExit: (info) => this.onProcessExit(sessionId, client, info),
    });
    chat.client = client;
    client.onNotification((method, params) => {
      if (method === "session/update") this.onSessionUpdate(sessionId, client, params as AcpSessionNotification);
    });
    client.onRequest(async (method, params, id) => {
      if (method === "session/request_permission") return this.onPermissionRequest(sessionId, client, params as AcpRequestPermissionRequest);
      if (method === "elicitation/create") return this.onElicitation(sessionId, client, params as AcpRequestElicitation, id);
      if (method === "fs/read_text_file") return this.readTextFile(params);
      if (method === "fs/write_text_file") return this.writeTextFile(params);
      if (method === "terminal/create") return this.createTerminal(sessionId, params);
      if (method === "terminal/output") return this.terminalOutput(sessionId, params);
      if (method === "terminal/wait_for_exit") return this.waitForTerminalExit(sessionId, params);
      if (method === "terminal/kill") return this.killTerminal(sessionId, params);
      if (method === "terminal/release") return this.releaseTerminal(sessionId, params);
      throw new AcpError(`Unsupported client method: ${method}`, -32601);
    });
    this.setStatus(sessionId, "idle");
    try {
      const init = await client.request<AcpInitializeResult>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          // Answering the agent's question forms is what fills the question cards.
          elicitation: { form: {} },
        },
        clientInfo: { name: "Peacock" },
      });
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
        throw new Error(`Antigravity speaks ACP ${init.protocolVersion}; Peacock speaks ${ACP_PROTOCOL_VERSION}`);
      let historyShown = false;
      if (chat.record.acpSessionId) {
        const previous = chat.items;
        chat.items = [];
        chat.messages.clear();
        chat.thoughts.clear();
        chat.tools.clear();
        chat.plan = undefined;
        chat.replaying = true;
        try {
          const loaded = await client.request<AcpLoadSessionResult>(
            "session/load",
            { sessionId: chat.record.acpSessionId, cwd: chat.record.workspace, mcpServers: [] },
            120_000,
          );
          chat.acpSessionId = chat.record.acpSessionId;
          this.applySessionState(chat, loaded);
        } catch (error) {
          // Whatever the failure, the rows this window already had come back.
          chat.items = previous;
          chat.messages.clear();
          chat.thoughts.clear();
          chat.tools.clear();
          for (const item of previous) this.indexItem(chat, item);
          if (!(error instanceof AcpError && error.code === -32002)) {
            this.log(`could not load ${sessionId}`, error);
            throw error;
          }
          // The agent no longer holds this conversation (pruned, or saved by
          // another app). Keep the rows and open a new one, so the chat keeps
          // working instead of failing every send.
          chat.acpSessionId = undefined;
          chat.record.acpSessionId = undefined;
          this.log(`could not load ${sessionId}; opening a new agent conversation`, error);
          this.addNotice(chat, "Antigravity", "이전 대화를 불러오지 못해 새 대화로 이어갑니다.", "warning");
        } finally {
          chat.replaying = false;
        }
        historyShown = true;
      }
      if (!chat.acpSessionId) {
        const created = await client.request<AcpNewSessionResult>(
          "session/new",
          { cwd: chat.record.workspace, mcpServers: [] },
          120_000,
        );
        chat.acpSessionId = created.sessionId;
        chat.record.acpSessionId = created.sessionId;
        this.options.store.reportSession(sessionId, created.sessionId);
        this.applySessionState(chat, created);
        await this.applyLaunch(sessionId, client, chat.record.launch);
      }
      if (historyShown) {
        this.bump(sessionId);
        this.options.emit({ type: "transcript.invalidated", sessionId });
      }
      this.emitConfig(sessionId);
      this.emitCommands(sessionId);
      this.bump(sessionId);
      this.setStatus(sessionId, "idle");
      this.emitUpdated(sessionId);
      return client;
    } catch (error) {
      client.close();
      if (chat.client === client) chat.client = undefined;
      throw error;
    }
  }

  private onProcessExit(sessionId: string, client: AcpClient, info: { code: number | null; signal: string | null; stderr: string }): void {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.client !== client) return;
    chat.client = undefined;
    for (const pending of chat.pending.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.updateTool(chat, pending.toolId, (tool) => ({ ...tool, status: "cancelled" }));
    }
    chat.pending.clear();
    chat.queued = [];
    this.cancelQuestions(chat);
    this.stopTerminals(chat);
    for (const id of chat.streamingMessages) {
      const message = chat.messages.get(id);
      if (message) this.setItem(chat, { ...message, streaming: false });
    }
    for (const id of chat.streamingThoughts) {
      const thought = chat.thoughts.get(id);
      if (thought) this.setItem(chat, { ...thought, streaming: false });
    }
    chat.streamingMessages.clear();
    chat.streamingThoughts.clear();
    chat.working = false;
    chat.turnStartedAt = undefined;
    if (info.code !== null && info.code !== 0)
      this.addNotice(chat, "Antigravity", info.stderr.trim() || `agy acp exited with ${info.code}`, "warning");
    this.setStatus(sessionId, "idle");
    this.emitUpdated(sessionId);
    if (!this.disposed && !client.closing)
      this.log(`${sessionId}: agy acp exited${info.code === null ? "" : ` (${info.code})`}`);
  }

  private onSessionUpdate(sessionId: string, client: AcpClient, notification: AcpSessionNotification): void {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.client !== client) return;
    const update = notification.update;
    if (!update || typeof update.sessionUpdate !== "string") return;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (chat.replaying) this.chunkMessage(chat, "user", update);
        return;
      case "agent_message_chunk":
        this.chunkMessage(chat, "assistant", update);
        return;
      case "agent_thought_chunk":
        this.chunkThought(chat, update);
        return;
      case "tool_call":
        this.applyTool(chat, update);
        return;
      case "tool_call_update":
        this.applyTool(chat, update);
        return;
      case "plan":
        this.applyPlan(chat, update);
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          chat.commands = update.availableCommands.map((command) => availableCommand(command));
          this.emitCommands(sessionId);
        }
        return;
      case "session_info_update": {
        const title = typeof update.title === "string" ? update.title.trim() : "";
        const record = this.options.store.get(sessionId);
        if (title && record && isDefaultSessionTitle(record.title)) {
          this.options.store.rename(sessionId, title);
          chat.record.title = title;
          this.emitUpdated(sessionId);
        }
        return;
      }
      case "current_mode_update":
        if (typeof update.currentModeId === "string") {
          chat.mode = update.currentModeId;
          const mode = chat.configs.find((entry) => entry.category === "mode" || entry.id === "mode");
          if (mode) mode.currentValue = update.currentModeId;
          this.emitConfig(sessionId);
          this.emitUpdated(sessionId);
        }
        return;
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          chat.configs = update.configOptions;
          this.emitConfig(sessionId);
          this.emitUpdated(sessionId);
        }
        return;
      case "usage_update":
        if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) {
          chat.usage = { used: update.used, size: update.size };
          this.bump(sessionId);
          this.emitUpdated(sessionId);
        }
        return;
      case "notice":
        if (typeof update.title === "string")
          this.addNotice(
            chat,
            update.title,
            typeof update.description === "string" ? update.description : "",
            update.severity === "error" ? "warning" : update.severity === "success" ? "success" : "neutral",
          );
        return;
      default:
        // Compaction, subagent and extension updates have no card in this chat yet.
        return;
    }
  }

  private chunkMessage(chat: AcpChat, role: "user" | "assistant", update: AcpSessionUpdate): void {
    const block = update.content;
    if (!block || Array.isArray(block) || block.type !== "text" || !block.text) return;
    if (role === "assistant") chat.turnSpoke = true;
    // A background task can wake the agent outside a prompt; those chunks are not
    // a live turn, so nothing must stay marked streaming with no turn to settle it.
    const live = role === "assistant" && chat.working;
    const key = update.messageId ?? `${chat.turnSeq}:${role}`;
    const id = `${chat.record.id}:msg:${key}`;
    const existing = chat.messages.get(id);
    if (existing) {
      const next: ChatMessage = { ...existing, content: existing.content + block.text, streaming: live };
      this.setItem(chat, next);
      if (role === "assistant")
        this.options.emit({ type: "message.delta", sessionId: chat.record.id, messageId: id, delta: block.text, streaming: live });
      return;
    }
    if (role === "assistant" && chat.currentAssistant && chat.currentAssistant !== id) this.settleMessage(chat, chat.currentAssistant);
    if (live) this.landSteers(chat);
    const row: ChatMessage = {
      id,
      kind: "message",
      sessionId: chat.record.id,
      role,
      content: block.text,
      createdAt: clockLabel(Date.now()),
      streaming: live,
    };
    this.appendItem(chat, row);
    if (role === "assistant") {
      chat.currentAssistant = id;
      if (live) chat.streamingMessages.add(id);
      else if (!chat.replaying) this.announceBackground(chat);
    }
  }

  private chunkThought(chat: AcpChat, update: AcpSessionUpdate): void {
    const block = update.content;
    if (!block || Array.isArray(block) || block.type !== "text" || !block.text) return;
    const live = chat.working;
    const key = update.messageId ?? `${chat.turnSeq}:thought`;
    const id = `${chat.record.id}:thought:${key}`;
    const existing = chat.thoughts.get(id);
    if (existing) {
      const next: ThoughtActivity = { ...existing, content: existing.content + block.text, streaming: live };
      this.setItem(chat, next);
      this.options.emit({ type: "thought.delta", sessionId: chat.record.id, thoughtId: id, delta: block.text, streaming: live });
      return;
    }
    if (chat.currentThought && chat.currentThought !== id) this.settleThought(chat, chat.currentThought);
    if (live) this.landSteers(chat);
    const row: ThoughtActivity = {
      id,
      kind: "thought",
      sessionId: chat.record.id,
      content: block.text,
      createdAt: clockLabel(Date.now()),
      streaming: live,
    };
    this.appendItem(chat, row);
    chat.currentThought = id;
    if (live) chat.streamingThoughts.add(id);
  }

  /**
   * A background task or subagent woke the agent outside a prompt. The turn the
   * user started is over, but this reply is new: mark it unread and ping, so a
   * session does not look finished while the agent still has something to say.
   */
  private announceBackground(chat: AcpChat): void {
    if (this.unread.has(chat.record.id)) return;
    this.setStatus(chat.record.id, this.statuses.get(chat.record.id) ?? "idle", "message");
  }

  private applyTool(chat: AcpChat, update: AcpSessionUpdate): void {
    if (typeof update.toolCallId !== "string") return;
    const rowId = `${chat.record.id}:${update.toolCallId}`;
    const known = chat.tools.get(rowId);
    const content = outputOf(Array.isArray(update.content) ? update.content : undefined);
    const rawInput = update.rawInput;
    const rawOutput = update.rawOutput;
    const command = commandOf(rawInput);
    const status = update.status ? toolStatus(update.status) : (known?.status ?? "pending");
    const name = update.name ?? known?.name ?? update.kind ?? "tool";
    const description = update.title ?? known?.description ?? name;
    const target = update.locations?.[0]?.path ?? content.path ?? known?.targetPath;
    const output = content.output ?? known?.output ?? (typeof rawOutput === "string" ? rawOutput : undefined);
    const row: ToolActivity = {
      id: rowId,
      kind: "tool",
      sessionId: chat.record.id,
      name,
      description,
      ...(command ?? known?.command ? { command: command ?? known?.command } : {}),
      status,
      createdAt: known?.createdAt ?? clockLabel(Date.now()),
      ...(output ? { output } : {}),
      ...(content.diff ?? known?.diff ? { diff: content.diff ?? known?.diff } : {}),
      ...(target ? { targetPath: target } : {}),
      ...(known?.permissionOptions ? { permissionOptions: known.permissionOptions } : {}),
    };
    chat.tools.set(rowId, row);
    const index = chat.items.findIndex((item) => item.id === rowId);
    if (index >= 0) {
      chat.items[index] = row;
      this.bump(chat.record.id);
      this.options.emit({ type: "tool.updated", tool: row });
    } else {
      if (chat.working) this.landSteers(chat);
      this.appendItem(chat, row);
    }
  }

  private applyPlan(chat: AcpChat, update: AcpSessionUpdate): void {
    if (!Array.isArray(update.entries)) return;
    const id = `${chat.record.id}:plan`;
    const plan: PlanActivity = {
      id,
      kind: "plan",
      sessionId: chat.record.id,
      entries: update.entries.map((entry) => ({ content: entry.content, status: entry.status })),
      createdAt: chat.plan?.createdAt ?? clockLabel(Date.now()),
    };
    this.setItem(chat, plan);
    chat.plan = plan;
    this.options.emit({ type: "plan.updated", plan });
  }

  private settleMessage(chat: AcpChat, id: string): void {
    const message = chat.messages.get(id);
    if (!message) return;
    const settled: ChatMessage = { ...message, streaming: false };
    this.setItem(chat, settled);
    chat.streamingMessages.delete(id);
    this.options.emit({ type: "message.updated", message: settled });
  }

  private settleThought(chat: AcpChat, id: string): void {
    const thought = chat.thoughts.get(id);
    if (!thought) return;
    const settled: ThoughtActivity = { ...thought, streaming: false };
    this.setItem(chat, settled);
    chat.streamingThoughts.delete(id);
    this.options.emit({ type: "thought.delta", sessionId: chat.record.id, thoughtId: id, delta: "", streaming: false });
    this.bump(chat.record.id);
  }

  // ---- the turn

  private async runPrompt(sessionId: string, client: AcpClient, prompt: AcpContentBlock[]): Promise<void> {
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) return;
    chat.working = true;
    chat.cancelRequested = false;
    chat.interrupted = false;
    chat.turnSpoke = false;
    chat.turnStartedAt = Date.now();
    chat.turnSeq += 1;
    chat.turnOutcome = undefined;
    chat.activity = "응답을 기다리는 중";
    chat.activePrompts += 1;
    this.setStatus(sessionId, "running");
    this.emitUpdated(sessionId);
    let outcome: TurnOutcome = TURN_ENDED;
    try {
      const result = await client.request<AcpPromptResponse>(
        "session/prompt",
        { sessionId: chat.acpSessionId, prompt },
        0,
      );
      outcome = turnOutcome(typeof result?.stopReason === "string" ? result.stopReason : "");
    } catch (error) {
      if (!chat.cancelRequested && !chat.interrupted) {
        outcome = { failed: true, activity: "failed" };
        this.addNotice(chat, "Antigravity", error instanceof Error ? error.message : String(error), "warning");
      }
    } finally {
      chat.activePrompts = Math.max(0, chat.activePrompts - 1);
      chat.turnOutcome = outcome;
      // A steer is another `session/prompt` in this same turn. The first reply
      // ending must not mark the session idle while that request is still open.
      if (chat.activePrompts === 0) await this.finishTurn(sessionId, chat, client);
    }
  }

  /** Closes the turn once every prompt belonging to it has answered. */
  private async finishTurn(sessionId: string, chat: AcpChat, client: AcpClient): Promise<void> {
    // agy answered the steer's prompt, so it read it even if it wrote nothing
    // after; a cancelled turn never reached it, and the composer's chip goes with it.
    if (chat.cancelRequested) chat.unreadSteers = [];
    else this.landSteers(chat);
    for (const id of [...chat.streamingMessages]) this.settleMessage(chat, id);
    for (const id of [...chat.streamingThoughts]) this.settleThought(chat, id);
    // An approval or form the agent left open ended with this turn.
    this.settleTurnDependents(chat);
    const outcome = chat.turnOutcome ?? TURN_ENDED;
    const next = chat.cancelRequested ? undefined : chat.queued.shift();
    if (!chat.cancelRequested) {
      // A limit or refusal explains why a turn that looks over may not be done.
      if (outcome.notice) this.addNotice(chat, "Antigravity", outcome.notice, outcome.tone ?? "neutral");
      // Nothing follows and the agent never wrote a closing message: say the
      // turn is over, so a silent stop cannot read as the window losing the work.
      else if (!next && outcome.activity === "completed" && !chat.turnSpoke)
        this.addNotice(chat, "Antigravity", "에이전트가 마무리 메시지 없이 턴을 끝냈습니다.", "neutral");
    }
    chat.interrupted = false;
    chat.turnStartedAt = undefined;
    chat.activity = undefined;
    chat.turnOutcome = undefined;
    this.options.store.touch(sessionId);
    if (next) {
      // The chat stays running: a steer, a flush or a queue that was already
      // waiting opens its turn here, so it never passes through idle.
      try {
        const body = await this.promptBlocks(chat, next);
        this.appendUser(chat, next);
        void this.runPrompt(sessionId, this.chatFor(sessionId).client ?? client, body);
      } catch (error) {
        // A queued message whose attachments cannot be read must not leave the
        // chat looking busy with no turn behind it.
        chat.working = false;
        this.addNotice(chat, "Antigravity", error instanceof Error ? error.message : String(error), "warning");
        this.setStatus(sessionId, "failed", "failed");
        this.emitUpdated(sessionId);
      }
      return;
    }
    chat.working = false;
    this.setStatus(sessionId, outcome.failed ? "failed" : "idle", outcome.activity);
    this.emitUpdated(sessionId);
  }

  private async promptBlocks(chat: AcpChat, input: ResolvedMessageInput): Promise<AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = [];
    const body = input.text.trim();
    if (body) blocks.push({ type: "text", text: body });
    for (const image of input.images) {
      const data = image.data || (image.nativePath ? (await readFile(image.nativePath)).toString("base64") : "");
      if (data) blocks.push({ type: "image", data, mimeType: image.mimeType });
    }
    for (const file of input.files) {
      blocks.push({
        type: "resource_link",
        uri: pathToFileURL(file.nativePath).toString(),
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
      });
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    return blocks;
  }

  /** agy started a new step after a steer: the steer has been taken up, so its user row goes in first. */
  private landSteers(chat: AcpChat): void {
    if (chat.replaying) return;
    for (const steer of chat.unreadSteers.splice(0)) this.appendUser(chat, steer);
  }

  private appendUser(chat: AcpChat, input: ResolvedMessageInput): void {
    const id = `${chat.record.id}:user:${chat.turnSeq}:${Date.now()}`;
    const row: ChatMessage = {
      id,
      kind: "message",
      sessionId: chat.record.id,
      role: "user",
      content: input.text.trim() || (input.images.length > 0 ? `[${input.images.length} images]` : `[${input.files.length} files]`),
      ...(input.images.length > 0
        ? {
            images: input.images.map((image) => ({
              id: image.id,
              name: image.name,
              mimeType: image.mimeType,
              data: image.data,
            })),
          }
        : {}),
      createdAt: clockLabel(Date.now()),
      streaming: false,
    };
    this.appendItem(chat, row);
  }

  // ---- permissions

  private async onPermissionRequest(sessionId: string, client: AcpClient, params: AcpRequestPermissionRequest): Promise<{ outcome: AcpPermissionOutcome }> {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.client !== client || typeof params?.toolCall?.toolCallId !== "string") return { outcome: { outcome: "cancelled" } };
    const toolId = `${chat.record.id}:${params.toolCall.toolCallId}`;
    const tool = params.toolCall;
    const command = commandOf(tool.rawInput);
    const options = Array.isArray(params.options) ? params.options : [];
    if (options.length === 0) return { outcome: { outcome: "cancelled" } };
    this.applyTool(
      chat,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: tool.toolCallId,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.name ? { name: tool.name } : {}),
        ...(tool.kind ? { kind: tool.kind } : {}),
        ...(tool.status ? { status: tool.status } : {}),
        ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      },
    );
    const match = command && this.options.commandRules ? await this.options.commandRules.decide(chat.record.workspace, "bash", command) : undefined;
    if (match) {
      const choice = options.find((option) => (match.decision === "allow" ? option.kind.startsWith("allow") : option.kind.startsWith("reject")));
      if (choice) {
        this.updateTool(chat, toolId, (row) => ({ ...row, autoDecision: match, status: match.decision === "allow" ? "approved" : "denied" }));
        return { outcome: { outcome: "selected", optionId: choice.optionId } };
      }
    }
    const permissionOptions = options.map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
    }));
    const { promise, resolve } = deferred<{ outcome: AcpPermissionOutcome }>();
    const pending: PendingApproval = {
      toolId,
      sessionId,
      toolName: tool.name ?? tool.title ?? "tool",
      ...(command ? { command } : {}),
      options,
      resolve,
    };
    chat.pending.set(toolId, pending);
    this.updateTool(chat, toolId, (row) => ({ ...row, status: "approval-required", permissionOptions }));
    this.setStatus(sessionId, "waiting", "permission");
    return promise;
  }

  private findApproval(toolId: string): PendingApproval | undefined {
    for (const chat of this.chats.values()) {
      const pending = chat.pending.get(toolId);
      if (pending) return pending;
    }
    return undefined;
  }

  /**
   * A question form from the agent (`elicitation/create`, form mode): one card per
   * field, answered from this window, and sent back as `accept` with every value.
   */
  private onElicitation(
    sessionId: string,
    client: AcpClient,
    params: AcpRequestElicitation,
    requestId: string | number,
  ): Promise<AcpElicitationResult> {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.client !== client)
      return Promise.reject(new AcpError("This session's agent is not running", -32002));
    const mode = typeof params?.mode === "string" ? params.mode : undefined;
    // Only forms are advertised in `initialize`, and an unadvertised mode is invalid.
    if (mode !== "form") return Promise.reject(new AcpError(`Unsupported elicitation mode: ${mode ?? "none"}`, -32602));
    const message = typeof params.message === "string" && params.message.trim() ? params.message.trim() : "Antigravity asks a question";
    const schema: AcpElicitationSchema =
      params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : {};
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const fields = Object.entries(properties);
    if (fields.length === 0) return Promise.resolve({ action: "accept", content: {} });
    const key = String(requestId);
    const { promise, resolve } = deferred<AcpElicitationResult>();
    const ask: PendingAsk = { key, fields: new Map(), resolve };
    const askId = chat.askSeq++;
    const createdAt = clockLabel(Date.now());
    for (const [index, [name, field]] of fields.entries()) {
      const cardId = `${chat.record.id}:ask:${askId}:${index}`;
      ask.fields.set(name, { cardId, field });
      const choices = elicitationChoices(field);
      const row: QuestionActivity = {
        id: cardId,
        kind: "question",
        sessionId: chat.record.id,
        question: elicitationQuestion(message, name, field),
        options: choices.map((choice) => ({
          label: choice.label,
          ...(field.default === choice.value ? { recommended: true } : {}),
        })),
        multi: field.type === "array",
        status: "pending",
        createdAt,
        answerable: true,
        tag: "pending",
        expectedSessionId: chat.record.id,
      };
      this.appendItem(chat, row);
      this.options.emit({ type: "question.updated", question: row });
    }
    chat.elicit.set(key, ask);
    this.setStatus(sessionId, "waiting", "permission");
    return promise;
  }

  private updateQuestion(chat: AcpChat, id: string, change: (row: QuestionActivity) => QuestionActivity): void {
    const current = chat.items.find((item) => item.id === id);
    if (current?.kind !== "question") return;
    const next = change(current);
    this.setItem(chat, next);
    this.options.emit({ type: "question.updated", question: next });
  }

  private async readTextFile(request: unknown): Promise<{ content: string }> {
    const value = record(request);
    const file = text(value.path);
    if (!file || !path.isAbsolute(file)) throw new AcpError("File path must be absolute", -32602);
    const body = await readFile(file, "utf8");
    if (Buffer.byteLength(body, "utf8") > MAX_FILE_BYTES) throw new AcpError("File is too large", -32602);
    const line = numberValue(value.line);
    const limit = numberValue(value.limit);
    if (line === undefined && limit === undefined) return { content: body };
    const lines = body.split("\n");
    const from = Math.max(0, (line ?? 1) - 1);
    const to = limit === undefined ? lines.length : from + Math.max(0, limit);
    return { content: lines.slice(from, to).join("\n") };
  }

  private async writeTextFile(request: unknown): Promise<Record<string, never>> {
    const value = record(request);
    const file = text(value.path);
    const content = text(value.content);
    if (!file || !path.isAbsolute(file) || content === undefined) throw new AcpError("File path and content are required", -32602);
    await writeFile(file, content, "utf8");
    return {};
  }

  /** ACP terminals: the agent's shell command runs as a client process, with bounded output. */
  private createTerminal(sessionId: string, request: unknown): { terminalId: string } {
    const value = record(request);
    const command = text(value.command);
    if (!command) throw new AcpError("Terminal command is required", -32602);
    const chat = this.chatFor(sessionId);
    const args = Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === "string") : [];
    const cwd = text(value.cwd);
    if (cwd !== undefined && !path.isAbsolute(cwd)) throw new AcpError("Terminal cwd must be absolute", -32602);
    const env: Record<string, string> = { ...(chat.env ?? process.env) } as Record<string, string>;
    if (Array.isArray(value.env))
      for (const entry of value.env) {
        const variable = record(entry);
        if (typeof variable.name === "string" && typeof variable.value === "string") env[variable.name] = variable.value;
      }
    const child = spawnChild(command, args, {
      cwd: cwd ?? chat.record.workspace,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const limit = typeof value.outputByteLimit === "number" && value.outputByteLimit > 0 ? Math.floor(value.outputByteLimit) : 1024 * 1024;
    const terminal: AcpTerminal = { child, output: "", truncated: false, limit, waiters: [] };
    const append = (chunk: Buffer | string): void => {
      terminal.output += chunk.toString();
      const bytes = Buffer.from(terminal.output);
      if (bytes.byteLength <= limit) return;
      terminal.truncated = true;
      let start = bytes.byteLength - limit;
      // keep the tail on a UTF-8 character boundary, not in the middle of one
      while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
      terminal.output = bytes.subarray(start).toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => {
      append(error.message);
      terminal.exit = { exitCode: 1, signal: null };
      for (const resolve of terminal.waiters.splice(0)) resolve();
    });
    child.on("exit", (code, signal) => {
      terminal.exit = { exitCode: code, signal };
      for (const resolve of terminal.waiters.splice(0)) resolve();
    });
    const terminalId = randomUUID();
    chat.terminals.set(terminalId, terminal);
    return { terminalId };
  }

  private terminalOutput(sessionId: string, request: unknown): Record<string, unknown> {
    const value = record(request);
    const terminal = this.chatFor(sessionId).terminals.get(text(value.terminalId) ?? "");
    if (!terminal) throw new AcpError("Terminal not found", -32002);
    return {
      output: terminal.output,
      truncated: terminal.truncated,
      ...(terminal.exit
        ? { exitStatus: { exitCode: terminal.exit.exitCode, signal: terminal.exit.signal } }
        : {}),
    };
  }

  private waitForTerminalExit(sessionId: string, request: unknown): Promise<Record<string, unknown>> {
    const value = record(request);
    const terminal = this.chatFor(sessionId).terminals.get(text(value.terminalId) ?? "");
    if (!terminal) return Promise.reject(new AcpError("Terminal not found", -32002));
    if (terminal.exit) return Promise.resolve({ exitCode: terminal.exit.exitCode, signal: terminal.exit.signal });
    return new Promise((resolve) => {
      terminal.waiters.push(() => resolve({ exitCode: terminal.exit?.exitCode ?? null, signal: terminal.exit?.signal ?? null }));
    });
  }

  private killTerminal(sessionId: string, request: unknown): Record<string, never> {
    const value = record(request);
    const terminal = this.chatFor(sessionId).terminals.get(text(value.terminalId) ?? "");
    if (!terminal) throw new AcpError("Terminal not found", -32002);
    terminal.child.kill("SIGTERM");
    return {};
  }

  private releaseTerminal(sessionId: string, request: unknown): Record<string, never> {
    const value = record(request);
    const chat = this.chatFor(sessionId);
    const terminalId = text(value.terminalId) ?? "";
    const terminal = chat.terminals.get(terminalId);
    if (!terminal) return {};
    terminal.child.kill("SIGTERM");
    chat.terminals.delete(terminalId);
    return {};
  }

  private stopTerminals(chat: AcpChat): void {
    for (const terminal of chat.terminals.values()) terminal.child.kill("SIGTERM");
    chat.terminals.clear();
  }

  // ---- session state and rows

  private applySessionState(chat: AcpChat, result: AcpNewSessionResult | AcpLoadSessionResult): void {
    if (Array.isArray(result.configOptions)) chat.configs = result.configOptions;
    chat.mode = result.modes?.currentModeId ?? configValue(chat.configs, "mode");
  }

  private async applyLaunch(sessionId: string, client: AcpClient, launch: AntigravityAcpSessionRecord["launch"]): Promise<void> {
    if (!launch) return;
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) return;
    const set = async (configId: string, value: string): Promise<boolean> => {
      try {
        const result = await client.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
          sessionId: chat.acpSessionId,
          configId,
          value,
        });
        if (Array.isArray(result?.configOptions)) chat.configs = result.configOptions;
        return true;
      } catch (error) {
        this.addNotice(chat, "Antigravity", `설정을 적용하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
        return false;
      }
    };
    const model = chat.configs.find((option) => option.category === "model" || option.id === "model");
    if (launch.model && model) await set(model.id, launch.model);
    const effort = chat.configs.find((option) => option.category === "thought_level" || option.id === "thinking");
    if (launch.effort && effort) {
      const requested = launch.effort;
      const offered = configOptionValues(effort);
      const value = offered.length === 0 ? requested : nearestEffort(requested, offered);
      if (value) {
        const applied = await set(effort.id, value);
        if (applied && value !== requested)
          this.addNotice(
            chat,
            "Antigravity",
            `이 모델은 '${requested}' 생각 수준을 지원하지 않아 '${value}'로 시작합니다.`,
            "warning",
          );
      }
    }
    if (launch.permissionMode) {
      try {
        await client.request("session/set_mode", { sessionId: chat.acpSessionId, modeId: launch.permissionMode });
        chat.mode = launch.permissionMode;
      } catch (error) {
        this.addNotice(chat, "Antigravity", `모드를 적용하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
    }
  }

  private emitConfig(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.options.emit({ type: "session.config", sessionId, options: chat.configs.map(toAgentConfigOption) });
  }

  private emitCommands(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    // An empty answer is still an answer: the composer's palette stops waiting.
    this.options.emit({ type: "session.commands", sessionId, commands: chat.commands });
  }

  private setStatus(
    sessionId: string,
    status: SessionStatus,
    activity?: "completed" | "failed" | "permission" | "message",
  ): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    const changed = this.statuses.get(sessionId) !== status;
    this.statuses.set(sessionId, status);
    if (changed) this.bump(sessionId);
    if (activity) this.unread.add(sessionId);
    if (changed || activity) this.emitUpdated(sessionId);
    if (activity)
      this.options.emit({
        type: "session.activity",
        sessionId,
        title: chat.record.title,
        unread: true,
        category: activity,
      });
  }

  private bump(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    const chat = this.chats.get(sessionId);
    if (chat) chat.revision += 1;
  }

  private row(record: AntigravityAcpSessionRecord): AgentSession {
    const chat = this.chats.get(record.id);
    const folder = path.basename(record.workspace) || record.workspace;
    const changed = record.updatedAt ?? record.createdAt;
    const entry = agentCatalogEntry("antigravity");
    const capabilities = { ...(entry.chatCapabilities ?? entry.capabilities) };
    const model = chat ? configValue(chat.configs, "model") : undefined;
    const modelName = chat ? configName(chat.configs, "model") : undefined;
    const thinking = chat ? configValue(chat.configs, "thought_level") : undefined;
    const usagePercent = chat?.usage && chat.usage.size > 0 ? Math.round((chat.usage.used / chat.usage.size) * 100) : undefined;
    const live: SessionLiveStatus = {
      ...(chat?.turnStartedAt !== undefined ? { turnStartedAtMs: chat.turnStartedAt } : {}),
      ...(chat?.activity ? { activity: chat.activity } : {}),
      ...(chat?.plan && chat.plan.entries.length > 0 ? { todo: planPhases(chat.plan.entries) } : {}),
      ...(usagePercent !== undefined ? { contextPercent: usagePercent } : {}),
      ...(chat?.usage ? { contextTokens: chat.usage.used, contextWindow: chat.usage.size } : {}),
    };
    const baseStatus = this.statuses.get(record.id) ?? "idle";
    const status = (baseStatus === "running" || baseStatus === "idle") && chat && (chat.pending.size > 0 || chat.elicit.size > 0) ? "waiting" : baseStatus;
    return {
      id: record.id,
      title: record.title,
      subtitle: `${agentCatalogEntry("antigravity").name} · ${folder}`,
      workspace: record.workspace,
      runtime: "antigravity-acp",
      status,
      ...(this.revisions.has(record.id) ? { runRevision: this.revisions.get(record.id) } : {}),
      updatedAt: recentLabel(changed),
      updatedAtMs: timestampMs(changed),
      pinned: false,
      unread: this.unread.has(record.id),
      accent: "#3186FF",
      ownership: "gajae",
      attachment: "attached",
      ...(capabilities.approvals ? { approvalChannel: true } : {}),
      agentKind: "antigravity",
      surfaces: ["chat"],
      capabilities,
      ...(record.worktree ? { worktree: { ...record.worktree } } : {}),
      ...(model ? { model } : {}),
      ...(modelName ? { modelDisplay: modelName } : {}),
      ...(thinking ? { thinking } : {}),
      ...(chat?.mode ? { mode: chat.mode } : {}),
      ...(usagePercent !== undefined ? { usagePercent } : {}),
      ...(Object.keys(live).length > 0 ? { liveStatus: live } : {}),
    };
  }

  private emitUpdated(sessionId: string): void {
    const record = this.options.store.get(sessionId);
    if (record) this.options.emit({ type: "session.updated", session: this.row(record) });
  }

  // ---- transcript rows

  private chatFor(sessionId: string): AcpChat {
    const record = this.options.store.get(sessionId);
    if (!record) throw new AgentUnsupportedError("this Antigravity chat", sessionId);
    let chat = this.chats.get(sessionId);
    if (!chat) {
      chat = {
        record,
        items: [],
        messages: new Map(),
        thoughts: new Map(),
        tools: new Map(),
        configs: [],
        env: { ...process.env } as Record<string, string>,
        commands: [],
        revision: 0,
        replaying: false,
        working: false,
        activePrompts: 0,
        unreadSteers: [],
        cancelRequested: false,
        turnSeq: 0,
        streamingMessages: new Set(),
        streamingThoughts: new Set(),
        pending: new Map(),
        queued: [],
        elicit: new Map(),
        askSeq: 0,
        turnSpoke: false,
        terminals: new Map(),
      };
      this.chats.set(sessionId, chat);
    }
    return chat;
  }

  private chatItems(sessionId: string): TranscriptItem[] {
    return (this.chats.get(sessionId)?.items ?? []).map((item) => ({ ...item }));
  }

  private indexItem(chat: AcpChat, item: TranscriptItem): void {
    if (item.kind === "message") chat.messages.set(item.id, item);
    else if (item.kind === "thought") chat.thoughts.set(item.id, item);
    else if (item.kind === "tool") chat.tools.set(item.id, item);
    else if (item.kind === "plan") chat.plan = item;
  }

  private appendItem(chat: AcpChat, item: TranscriptItem): void {
    chat.items.push(item);
    this.indexItem(chat, item);
    this.bump(chat.record.id);
    // History replay is published once, when `session/load` finishes: the window re-reads
    // the transcript then instead of applying rows it already has.
    if (!chat.replaying) this.options.emit({ type: "transcript.appended", item });
  }

  private setItem(chat: AcpChat, item: TranscriptItem): void {
    const at = chat.items.findIndex((entry) => entry.id === item.id);
    if (at >= 0) chat.items[at] = item;
    else chat.items.push(item);
    this.indexItem(chat, item);
    this.bump(chat.record.id);
  }

  private updateTool(chat: AcpChat, toolId: string, change: (tool: ToolActivity) => ToolActivity): void {
    const current = chat.tools.get(toolId);
    if (!current) return;
    const next = change(current);
    chat.tools.set(toolId, next);
    this.setItem(chat, next);
    this.options.emit({ type: "tool.updated", tool: next });
  }

  private addNotice(chat: AcpChat, title: string, content: string, tone: NoticeActivity["tone"]): void {
    const row: NoticeActivity = {
      id: `${chat.record.id}:notice:${Date.now()}:${chat.items.length}`,
      kind: "notice",
      sessionId: chat.record.id,
      title,
      content,
      tone,
      createdAt: clockLabel(Date.now()),
    };
    this.appendItem(chat, row);
  }

  private stopProcess(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    chat?.client?.close();
    if (chat) chat.client = undefined;
  }

  private forget(sessionId: string): void {
    this.stopProcess(sessionId);
    const chat = this.chats.get(sessionId);
    if (chat) this.stopTerminals(chat);
    this.chats.delete(sessionId);
    this.statuses.delete(sessionId);
    this.unread.delete(sessionId);
    this.revisions.delete(sessionId);
  }
}

function availableCommand(command: AcpAvailableCommand): AgentCommand {
  return {
    name: command.name,
    description: command.description,
    ...(command.input?.hint ? { hint: command.input.hint } : {}),
  };
}

function withoutOptions(tool: ToolActivity): ToolActivity {
  const { permissionOptions: _options, ...rest } = tool;
  return rest;
}

function defaultSpawn(command: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): AcpProcess {
  return spawnChild(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  }) as unknown as AcpProcess;
}
