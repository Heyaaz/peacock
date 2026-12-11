import type {
  AgentConfigOption,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  HistorySession,
  MessageDelivery,
  TranscriptPage,
  TranscriptPageRequest,
  QuestionActivity,
  QuestionSubmission,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  WorkspaceFileIndex,
} from "../../shared/agent-contract.js";
import { transcriptDelivery } from "../../shared/transcript-item-equal.js";
import { transcriptSyncWindow } from "../../shared/transcript-page.js";
import type { ModelUsageReport } from "../../shared/model-usage.js";
import { toRemoteSession, type RemoteOperationName } from "../../shared/remote-protocol.js";
import { remoteConfigOptions, type RemoteSearchScope } from "../../shared/remote-mobile.js";
import type { ResolvedMessageInput } from "../gjc-sdk-controller.js";
import { projectTranscriptItemForDelivery } from "../transcript-body-preview.js";
import { redactModelUsageForRemote } from "./usage.js";
import {
  messageInput,
  questionIdempotencyKey,
  questionSubmission,
  requiredId,
  toolDecision,
} from "../gjc-input-validation.js";
import {
  allowedSessionRoots,
  createRemoteSession,
  remoteConfigChange,
  remoteRenameTitle,
} from "./session-control.js";
import {
  listSessionDirectory,
  readSessionFile,
  remoteWorkspaceIndex,
  sessionRelativePath,
  sessionRoot,
} from "./session-files.js";
import { remoteSearch, type RemoteSearchSource } from "./remote-search.js";

/**
 * The operations a remote device may run, expressed once for every transport.
 *
 * The host passes the same `AgentRouter` the Electron IPC layer uses, so a
 * phone and the desktop drive one runtime instead of two views of it. What is
 * deliberately *not* here is as important as what is: deletion, compaction, git
 * commits and pushes keep their native confirmation dialog and stay desktop-only.
 * Session creation is here only in the narrow form session-control.ts rebuilds.
 */

export interface RemoteOperationsHost {
  getConnection(): Promise<BackendConnection>;
  listSessions(): Promise<AgentSession[]>;
  listHistorySessions(): Promise<HistorySession[]>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage>;
  getTranscriptRevision(sessionId: string): Promise<string | undefined>;
  refreshSessionContext(sessionId: string): Promise<void>;
  listQueuedMessages(sessionId: string): Promise<{ id: string; text: string; mode: string; label: string }[]>;
  getGoal(sessionId: string): Promise<unknown>;
  listSubagents(sessionId: string): Promise<unknown[]>;
  getGitStatus(sessionId: string): Promise<unknown>;
  getDiff(sessionId: string): Promise<unknown>;
  readArtifact(sessionId: string, artifactId: string): Promise<unknown>;
  /**
   * What each provider's subscription has left, as the desktop reads it. Absent on a host that cannot read the
   * providers' traces; the answer goes through `redactModelUsageForRemote` before a device sees it.
   */
  readModelUsage?(): Promise<ModelUsageReport>;
  sendMessage(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery>;
  steerSession(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery>;
  queueFollowUp(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery>;
  flushQueuedNow(sessionId: string): Promise<boolean>;
  suggestNextInput(sessionId: string): Promise<string | null>;
  cancelRun(sessionId: string): Promise<void>;
  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void>;
  listPendingQuestions(sessionId: string): Promise<QuestionActivity[]>;
  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void>;
  markSessionRead(sessionId: string): Promise<void>;
  /** A session remote devices must neither see nor drive (a terminal shell, design §5.7). */
  hiddenFromRemote?(sessionId: string): boolean;
  /** The session a tool id names, when its runtime puts it there (design §5.7). */
  sessionOfTool?(toolId: string): string | undefined;
  // Session management a control device may ask for (design M5); absent on a host that does not
  // offer it. The calls only ever receive what session-control.ts rebuilt and checked.
  createSession?(input: CreateSessionInput): Promise<AgentSession>;
  renameSession?(sessionId: string, title: string): Promise<void>;
  setSessionConfig?(sessionId: string, configId: string, value: string): Promise<void>;
  /** The file names an `@` mention offers in a session's folder (design M6). */
  listWorkspaceFiles?(sessionId: string): Promise<WorkspaceFileIndex>;
}

/**
 * What some operations read besides the host: records the server keeps and helpers main.ts
 * hands it. Each is optional, and an operation that needs a missing one is refused.
 */
export interface RemoteOperationContext {
  /** The project root a local workspace belongs to (the repository's main working tree). */
  projectRoot?: (workspace: string) => Promise<string>;
  /** The model and effort choices the host last published for a session (`session.config`). */
  configOptions?: (sessionId: string) => readonly AgentConfigOption[] | undefined;
  /** The desktop's conversation search, read when a phone searches (design M6). */
  search?: () => RemoteSearchSource | undefined;
  /**
   * Books a new session against the asking device's rate, after the host has checked the request;
   * false when the device has started its share this minute (design M5).
   */
  admitCreation?: () => boolean;
}

export interface RemoteOperationParams {
  sessionId?: string;
  toolId?: string;
  artifactId?: string;
  beforeId?: string;
  aroundId?: string;
  gateId?: string;
  // The phone's file and search reads (design M6), from the query string.
  path?: string;
  query?: string;
  scope?: RemoteSearchScope;
  limit?: number;
}

/**
 * Per-device state for transcript delta reads.
 *
 * The controller's cache is shared with the desktop and is updated by its own
 * watcher, so a diff against that cache can be empty even though this remote
 * device missed the row. The server keeps what it last sent this device and
 * passes it here instead.
 */
export interface RemoteTranscriptContext {
  baseline?: readonly TranscriptItem[];
  remember?: (items: readonly TranscriptItem[]) => void;
}

/**
 * A remote device can attach images inline but cannot hand over native file
 * paths: those are resolved through desktop leases tied to a renderer process
 * that a phone does not have. Rejecting them here keeps a path string from ever
 * reaching the workspace.
 */
export function remoteMessageInput(value: unknown): ResolvedMessageInput {
  const input = messageInput(value);
  if (input.files.length > 0)
    throw new Error("Remote devices cannot attach native files; send images inline instead");
  if (input.images.some((image) => image.token))
    throw new Error("Remote devices cannot reference prepared attachments");
  return {
    text: input.text,
    images: input.images.map((image) => ({
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      data: image.data,
    })),
    files: [],
  };
}

export function remoteSessionId(value: unknown): string {
  return requiredId(value, "Session ID");
}

export async function runRemoteOperation(
  host: RemoteOperationsHost,
  operation: RemoteOperationName,
  params: RemoteOperationParams,
  body: unknown,
  transcript?: RemoteTranscriptContext,
  context: RemoteOperationContext = {},
): Promise<unknown> {
  const sessionId =
    params.sessionId === undefined ? undefined : remoteSessionId(params.sessionId);
  // refused here, on the desktop, whatever an older remote client asks for
  if (sessionId !== undefined && host.hiddenFromRemote?.(sessionId))
    throw new Error("This session is not available on remote devices");
  switch (operation) {
    case "state":
      return {
        connection: await host.getConnection(),
        sessions: (await host.listSessions())
          .filter((session) => !host.hiddenFromRemote?.(session.id))
          .map(toRemoteSession),
      };
    case "history-sessions":
      return host.listHistorySessions();
    case "transcript": {
      const items = (await host.getTranscript(sessionId!)).map(
        projectTranscriptItemForDelivery,
      );
      transcript?.remember?.(items);
      return items;
    }
    case "transcript-page": {
      const request =
        params.beforeId === undefined && params.aroundId === undefined
          ? undefined
          : {
              ...(params.beforeId === undefined ? {} : { beforeId: params.beforeId }),
              ...(params.aroundId === undefined ? {} : { aroundId: params.aroundId }),
            };
      return host.getTranscriptPage(sessionId!, request);
    }
    case "transcript-changes": {
      const previous = transcript?.baseline;
      const items = await host.getTranscript(sessionId!);
      const window = transcriptSyncWindow(items, previous).map(
        projectTranscriptItemForDelivery,
      );
      const change: TranscriptChange = transcriptDelivery(previous, window);
      transcript?.remember?.(window);
      return change;
    }
    case "transcript-revision":
      return host.getTranscriptRevision(sessionId!);
    case "context":
      await host.refreshSessionContext(sessionId!);
      return { ok: true };
    case "queued":
      return host.listQueuedMessages(sessionId!);
    case "goal":
      return host.getGoal(sessionId!);
    case "subagents":
      return host.listSubagents(sessionId!);
    case "git-status":
      return host.getGitStatus(sessionId!);
    case "diff":
      return host.getDiff(sessionId!);
    case "artifact":
      return host.readArtifact(sessionId!, requiredId(params.artifactId, "Artifact ID"));
    case "usage": {
      if (!host.readModelUsage) throw new Error("Model usage is not available on this host");
      // redacted here, where the answer is made, so no host can hand a device an account name
      return redactModelUsageForRemote(await host.readModelUsage());
    }
    case "send-message":
      return host.sendMessage(sessionId!, remoteMessageInput(messageBody(body)));
    case "steer":
      return host.steerSession(sessionId!, remoteMessageInput(messageBody(body)));
    case "queue-follow-up":
      return host.queueFollowUp(sessionId!, remoteMessageInput(messageBody(body)));
    case "flush-follow-ups":
      return host.flushQueuedNow(sessionId!);
    case "suggest-next-input":
      return host.suggestNextInput(sessionId!);
    case "cancel-run":
      return host.cancelRun(sessionId!);
    case "resolve-tool-call": {
      const toolId = requiredId(params.toolId, "Tool call ID");
      // a tool of a session kept off remote devices is refused like the session itself
      const owner = host.sessionOfTool?.(toolId);
      if (owner !== undefined && host.hiddenFromRemote?.(owner))
        throw new Error("This session is not available on remote devices");
      return host.resolveToolCall(toolId, toolDecision(decisionBody(body)));
    }
    case "pending-questions":
      return host.listPendingQuestions(sessionId!);
    case "answer-question": {
      const answer = questionBody(body);
      return host.answerQuestion(
        sessionId!,
        requiredId(params.gateId, "Question ID"),
        questionSubmission(answer.submission),
        questionIdempotencyKey(answer.idempotencyKey),
      );
    }
    case "mark-read":
      return host.markSessionRead(sessionId!);
    // Session management (design M5)
    case "session-roots":
      return allowedSessionRoots(host, context.projectRoot);
    case "create-session":
      return createRemoteSession(host, body, context.projectRoot, context.admitCreation);
    case "rename-session": {
      if (!host.renameSession) throw new Error("This host does not rename sessions for remote devices");
      return host.renameSession(sessionId!, remoteRenameTitle(body));
    }
    case "session-config":
      return remoteConfigOptions(context.configOptions?.(sessionId!) ?? []);
    case "set-session-config": {
      if (!host.setSessionConfig) throw new Error("This host does not change session settings for remote devices");
      const change = remoteConfigChange(body, context.configOptions?.(sessionId!));
      return host.setSessionConfig(sessionId!, change.configId, change.value);
    }
    // Files and search (design M6)
    case "workspace-files": {
      if (!host.listWorkspaceFiles) throw new Error("This host does not list files for remote devices");
      // only a session whose folder a phone may browse offers its names (local, not a broad folder)
      await sessionRoot(host, sessionId!);
      // the lister's own failure can name the folder's absolute path, which a phone is not sent
      const index = await host.listWorkspaceFiles(sessionId!).catch(() => {
        throw new Error("The session's file names could not be listed");
      });
      return remoteWorkspaceIndex(index);
    }
    case "session-files":
      return listSessionDirectory(await sessionRoot(host, sessionId!), sessionRelativePath(params.path));
    case "session-file":
      return readSessionFile(await sessionRoot(host, sessionId!), sessionRelativePath(params.path));
    case "search": {
      const source = context.search?.();
      if (!source) throw new Error("Search is not available on this host");
      if (params.query === undefined || params.scope === undefined || params.limit === undefined)
        throw new Error("A search needs words, a scope and a limit");
      return remoteSearch(host, source, params.query, params.scope, params.limit);
    }
    default: {
      const exhaustive: never = operation;
      throw new Error(`Unsupported remote operation: ${String(exhaustive)}`);
    }
  }
}

function messageBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error("Message input is required");
  const input = (body as { input?: unknown }).input;
  if (input === undefined) throw new Error("Message input is required");
  return input;
}

function questionBody(body: unknown): { submission: unknown; idempotencyKey: unknown } {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error("Question answer is required");
  const record = body as { submission?: unknown; idempotencyKey?: unknown };
  if (record.submission === undefined) throw new Error("Question answer is required");
  return { submission: record.submission, idempotencyKey: record.idempotencyKey };
}

function decisionBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new Error("Tool decision is required");
  const decision = (body as { decision?: unknown }).decision;
  if (decision === undefined) throw new Error("Tool decision is required");
  return decision;
}
