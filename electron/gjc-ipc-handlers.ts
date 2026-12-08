import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import type {
  FileAttachment,
  MessageDelivery,
  SessionRemovalResult,
  TranscriptPageRequest,
} from "../shared/agent-contract.js";
import { GJC_IPC } from "../shared/gjc-ipc.js";
import { endableWorkflow } from "../shared/session-progress.js";
import {
  createSessionInput,
  gitPaths,
  messageInput,
  pullRequestInput,
  questionIdempotencyKey,
  questionSubmission,
  requiredId,
  requiredString,
  toolDecision,
} from "./gjc-input-validation.js";
// The attachment validation moved behind a shared module so the remote access
// server applies the same rules, but this stays the name the IPC tests use.
export { messageInput } from "./gjc-input-validation.js";
import {
  destructiveSlashAction,
  destructiveSlashMessage,
} from "./gjc-sdk-controller.js";
import { AgentUnsupportedError, type AgentExtrasFacet, type FullAgentHost } from "./agent-host.js";
import { AttachmentStore } from "./attachment-store.js";
import { fileAttachment } from "./settings-ipc-handlers.js";
import type { ResolvedMessageInput } from "./gjc-sdk-controller.js";
import { END_WORKFLOW_DETAIL, endWorkflowMessage, hostFormat, hostText } from "./host-text.js";
import { pushDestination } from "./gjc-sdk-git.js";
import type { PullRequestService } from "./pull-request-service.js";
import type { TurnBaselines } from "./turn-baselines.js";
import { parseDiffScope, type DiffScope } from "../shared/turn-diff.js";
import type { IpcSecurity } from "./ipc-security.js";
import type { SessionWorktreeRemoval } from "./session-worktree-removal.js";
import { projectTranscriptItemForDelivery } from "./transcript-body-preview.js";
import {
  handoffRequest,
  handoffSession as runHandoffSession,
} from "./provider-handoff.js";

type SessionRemoval = "delete" | "hide";

function sessionRemoval(value: unknown): SessionRemoval {
  if (value === "delete" || value === "hide") return value;
  throw new Error("Session removal must be delete or hide");
}

/** What a diff read asks for: nothing, or exactly `{ scope }`. */
function diffScopeOf(value: unknown): DiffScope {
  if (value === undefined) return "all";
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Diff options must be an object");
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate))
    if (key !== "scope") throw new Error("Diff options contain an unknown field");
  return parseDiffScope(candidate.scope);
}

function transcriptPageRequest(
  value: unknown,
): TranscriptPageRequest | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Transcript page request must be an object");

  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (key !== "beforeId" && key !== "aroundId")
      throw new Error("Transcript page request contains an unknown field");
  }

  const beforeId = candidate.beforeId;
  const aroundId = candidate.aroundId;
  const request: TranscriptPageRequest = {};
  for (const [name, id] of [
    ["beforeId", beforeId],
    ["aroundId", aroundId],
  ] as const) {
    if (id !== undefined) {
      const anchor = requiredString(id, `Transcript page ${name}`);
      if (anchor !== id || id.length > 256)
        throw new Error(`Transcript page ${name} is invalid`);
      request[name] = anchor;
    }
  }
  if (beforeId !== undefined && aroundId !== undefined)
    throw new Error(
      "Transcript page request cannot use both beforeId and aroundId",
    );

  return request;
}

export async function withResolvedMessageInput<T>(
  attachments: AttachmentStore,
  senderId: number,
  raw: unknown,
  operation: (input: ResolvedMessageInput) => Promise<T>,
): Promise<T> {
  const input = messageInput(raw);
  const imageTokens = input.images.flatMap((image) =>
    image.token ? [image.token] : [],
  );
  const tokens = [...imageTokens, ...input.files.map((file) => file.token)];
  if (new Set(tokens).size !== tokens.length)
    throw new Error("Attachment tokens cannot repeat");
  const leases = tokens.length ? await attachments.acquire(senderId, tokens) : [];
  for (const image of input.images) {
    if (!image.token) continue;
    const lease = leases.find((value) => value.token === image.token);
    const decodedSize = image.data
      ? Buffer.from(image.data, "base64").byteLength
      : lease?.size;
    if (
      !lease ||
      lease.kind !== "image" ||
      lease.name !== image.name ||
      lease.mimeType !== image.mimeType ||
      decodedSize !== lease.size
    ) {
      attachments.release(senderId, tokens);
      throw new Error("Attachment metadata mismatch");
    }
  }
  for (const file of input.files) {
    const lease = leases.find((value) => value.token === file.token);
    if (
      !lease ||
      lease.kind !== "file" ||
      lease.name !== file.name ||
      lease.mimeType !== file.mimeType ||
      lease.size !== file.size
    ) {
      attachments.release(senderId, tokens);
      throw new Error("Attachment metadata mismatch");
    }
  }
  const authoritativeBytes =
    leases.reduce((sum, lease) => sum + lease.size, 0) +
    input.images
      .filter((image) => !image.token)
      .reduce(
        (sum, image) => sum + Buffer.from(image.data, "base64").byteLength,
        0,
      );
  if (authoritativeBytes > 50 * 1024 * 1024) {
    if (tokens.length) attachments.release(senderId, tokens);
    throw new Error("Attachment size limit exceeded");
  }
  const byToken = new Map(leases.map((lease) => [lease.token, lease]));
  const resolved: ResolvedMessageInput = {
    text: input.text,
    images: input.images.map((image) =>
      image.token
        ? {
            id: image.id,
            name: image.name,
            mimeType: image.mimeType,
            data: image.data,
            nativePath: byToken.get(image.token)!.nativePath,
          }
        : {
            id: image.id,
            name: image.name,
            mimeType: image.mimeType,
            data: image.data,
          },
    ),
    files: input.files.map((file) => ({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      nativePath: byToken.get(file.token)!.nativePath,
    })),
  };
  try {
    const result = await operation(resolved);
    if (tokens.length) attachments.commit(senderId, tokens);
    return result;
  } catch (error) {
    if (tokens.length) attachments.release(senderId, tokens);
    if (leases.length === 0) throw error;
    let message = error instanceof Error ? error.message : String(error);
    for (const lease of leases)
      message = message.replaceAll(lease.nativePath, lease.name);
    throw new Error(message || "Attachment delivery failed");
  }
}

export function registerGjcIpcHandlers(
  controller: FullAgentHost & Partial<AgentExtrasFacet>,
  attachments: AttachmentStore,
  security: IpcSecurity,
  /** Asks about a session's worktree when the session is deleted; without it a delete leaves worktrees alone. */
  worktrees?: SessionWorktreeRemoval,
  /** Looks up and opens pull requests; without it those two calls are refused. */
  pullRequests?: PullRequestService,
  /** Where each session's latest turn began; without it a diff is always everything and a turn's cannot be asked for. */
  turnBaselines?: TurnBaselines,
): () => void {
  const handle = (channel: string, handler: (...args: any[]) => any): void => {
    ipcMain.handle(channel, security.guarded(async (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => {
      return handler(event, ...args);
    }));
  };
  const deliver = async (event: Electron.IpcMainInvokeEvent, sessionId: unknown, raw: unknown, method: "sendMessage" | "steerSession" | "queueFollowUp") => {
    const id = requiredId(sessionId, "Session ID");
    return withResolvedMessageInput<MessageDelivery | void>(
      attachments,
      event.sender.id,
      raw,
      async (input) => {
        security.owner(event);
        if (method === "sendMessage") {
          // A destructive slash command is the same operation as the explicit
          // action, so it crosses the same confirmation boundary here. Remote
          // control reaches the controller without this option and is refused.
          const action = destructiveSlashAction(input);
          if (action)
            await security.authorizeDestructive(event, {
              message: destructiveSlashMessage(action),
              confirmLabel: action === "goal-complete" ? "완료" : action === "compact" ? "압축" : "삭제",
              danger: action === "session-delete" || action === "goal-drop",
            });
          return controller.sendMessage(id, input, {
            allowDestructive: action !== undefined,
          });
        }
        if (method === "steerSession") return controller.steerSession(id, input);
        return controller.queueFollowUp(id, input);
      },
    );
  };
  handle(GJC_IPC.getConnection, () => controller.getConnection());
  handle(GJC_IPC.listSessions, () => controller.listSessions());
  handle(GJC_IPC.createSession, (_event, input: unknown) =>
    controller.createSession(createSessionInput(input)),
  );
  handle(GJC_IPC.handoffSession, (_event, input: unknown) =>
    runHandoffSession(controller, handoffRequest(input)),
  );
  handle(GJC_IPC.forkSession, (_event, input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Fork input is required");
    const candidate = input as { sourceSessionId?: unknown; title?: unknown; entryId?: unknown };
    if (
      candidate.title !== undefined &&
      (typeof candidate.title !== "string" || candidate.title.length > 256)
    )
      throw new Error("Fork title is invalid");
    if (candidate.entryId !== undefined && (typeof candidate.entryId !== "string" || !/^[\w-]{1,128}$/u.test(candidate.entryId)))
      throw new Error("Fork entry is invalid");
    return controller.forkSession({
      sourceSessionId: requiredId(
        candidate.sourceSessionId,
        "Source session ID",
      ),
      ...(typeof candidate.title === "string" && candidate.title.trim()
        ? { title: candidate.title.trim() }
        : {}),
      ...(typeof candidate.entryId === "string" ? { entryId: candidate.entryId } : {}),
    });
  });
  handle(
    GJC_IPC.renameSession,
    (_event, sessionId: unknown, title: unknown) =>
      controller.renameSession(
        requiredId(sessionId, "Session ID"),
        requiredString(title, "Session title"),
      ),
  );
  handle(GJC_IPC.resumeSession, (_event, sessionId: unknown) =>
    controller.resumeSession(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.listHistorySessions, () =>
    controller.listHistorySessions(),
  );
  handle(GJC_IPC.openHistorySession, (_event, sessionId: unknown) =>
    controller.openHistorySession(requiredId(sessionId, "Session ID")),
  );
  // Delete names the other GJC it would stop, and the answer is bound to that
  // pid: if another process holds the session by the time the delete runs, the
  // grant does not match and the user is asked again about that one.
  // The prompt shows as soon as the user clicks, so it may word itself from an
  // unchanged broker index; the delete re-reads, and a holder that differs from
  // the one the user agreed to changes the grant and asks again.
  const removalConfirmation = async (
    id: string,
    action: SessionRemoval,
    reuseUnchangedIndex = false,
  ) => {
    const title = controller.sessionTitle(id);
    // an omp chat (design §10) keeps its conversation in omp's own session file, which stays
    const runtime = (controller as { runtimeOf?(sessionId: string): string }).runtimeOf?.(id);
    if (runtime === "omp-rpc")
      return {
        grant: `${action}:${id}:omp`,
        holder: undefined,
        content: {
          message: "세션을 삭제할까요?",
          detail: [
            title,
            hostText("목록에서 지우고 이 세션의 omp를 종료합니다. omp의 세션 파일은 omp 기록에 남아 터미널에서 이어 갈 수 있습니다."),
          ]
            .filter(Boolean)
            .join("\n\n"),
          confirmLabel: "삭제",
          danger: true,
        },
      };
    if (runtime === "antigravity-acp")
      return {
        grant: `${action}:${id}:antigravity`,
        holder: undefined,
        content: {
          message: "세션을 삭제할까요?",
          detail: [
            title,
            hostText("목록에서 지우고 이 세션의 Antigravity를 종료합니다. 대화는 Antigravity 기록에 남아 CLI에서 이어 갈 수 있습니다."),
          ]
            .filter(Boolean)
            .join("\n\n"),
          confirmLabel: "삭제",
          danger: true,
        },
      };
    if (action === "hide")
      return {
        grant: `hide:${id}`,
        content: {
          message: "이 세션을 목록에서 숨길까요? GJC의 기록은 삭제되지 않습니다.",
          detail: title,
          confirmLabel: "숨기기",
        },
      };
    const holder = await controller
      .sessionHostElsewhere(id, { reuseUnchangedIndex })
      .catch(() => undefined);
    return {
      grant: `delete:${id}:${holder?.pid ?? "none"}`,
      holder,
      content: {
        message: "세션을 삭제할까요?",
        detail: [
          title,
          holder
            ? `${hostText(
                "다른 곳에서 실행 중인 GJC가 이 세션을 열고 있습니다. 삭제하면 그 GJC를 종료하고 대화 기록까지 삭제합니다. 그 GJC가 하던 작업은 중단됩니다.",
              )}\n${holder.terminal ? `${holder.terminal} · ` : ""}pid ${holder.pid}`
            : hostText("GJC 프로세스를 종료하고 대화 기록까지 삭제합니다. 목록에서만 숨기지 않습니다."),
        ]
          .filter(Boolean)
          .join("\n\n"),
        confirmLabel: holder ? "GJC 종료 후 삭제" : "삭제",
        danger: true,
      },
    };
  };
  // The window asks first and drops the row the moment the user agrees; the
  // delete or hide that follows uses that answer instead of asking twice.
  handle(GJC_IPC.confirmSessionRemoval, async (event, sessionId: unknown, action: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    const removal = sessionRemoval(action);
    const { grant, content } = await removalConfirmation(id, removal, true);
    // Hiding leaves GJC's history, which resumes in the session's folder, so only a delete asks
    // whether the session's worktree goes too.
    return security.preauthorize(
      event,
      grant,
      content,
      removal === "delete" && worktrees ? () => worktrees.remember(event, id) : undefined,
    );
  });
  handle(GJC_IPC.deleteSession, async (event, sessionId: unknown): Promise<SessionRemovalResult | void> => {
    const id = requiredId(sessionId, "Session ID");
    const { grant, content, holder } = await removalConfirmation(id, "delete");
    await security.authorizeDestructive(event, content, grant);
    // asked before the session goes: its row is what says which worktree it has
    const decision = await worktrees?.decide(event, id);
    await controller.deleteSession(id, holder ? { stopHost: holder.pid } : undefined);
    // the agent has stopped, and nothing is removed unless the delete itself went through
    if (decision) return { worktree: await worktrees!.run(decision) };
  });
  // Deleting GJC's own saved history is not available through the public SDK on
  // gjc/0.18.12: `session.delete` answers operation_failed with an unknown outcome
  // and leaves the row and its transcript in place (reproduced on a throwaway
  // session with the exact input the app sends). Hiding is the separate, honest
  // action that only stops this window from listing the session; nothing GJC owns
  // is destroyed, and the transcript stays readable on disk.
  handle(GJC_IPC.hideSession, async (event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    const { grant, content } = await removalConfirmation(id, "hide");
    await security.authorizeDestructive(event, content, grant);
    return controller.hideSession(id);
  });
  handle(GJC_IPC.getTranscript, async (_event, sessionId: unknown) =>
    (await controller.getTranscript(requiredId(sessionId, "Session ID"))).map(
      projectTranscriptItemForDelivery,
    ),
  );
  handle(
    GJC_IPC.getTranscriptPage,
    (_event, sessionId: unknown, request: unknown) =>
      controller.getTranscriptPage(
        requiredId(sessionId, "Session ID"),
        transcriptPageRequest(request),
      ),
  );
  handle(GJC_IPC.getTranscriptChanges, (_event, sessionId: unknown) =>
    controller.getTranscriptChanges(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.getTranscriptRevision, (_event, sessionId: unknown) =>
    controller.getTranscriptRevision(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.watchTranscripts, (_event, sessionIds: unknown) => {
    if (!Array.isArray(sessionIds))
      throw new Error("Watched transcript sessions must be an array");
    if (sessionIds.length > 64)
      throw new Error("Watched transcript sessions exceed the limit");
    controller.watchTranscripts(
      sessionIds.map((sessionId) => requiredId(sessionId, "Session ID")),
    );
  });
  handle(GJC_IPC.refreshSessionContext, (_event, sessionId: unknown) =>
    controller.refreshSessionContext(requiredId(sessionId, "Session ID")),
  );
  handle(
    GJC_IPC.setSessionConfig,
    (_event, sessionId: unknown, configId: unknown, value: unknown) => {
      if (typeof value !== "string")
        throw new Error("Config value must be a string");
      return controller.setSessionConfig(
        requiredId(sessionId, "Session ID"),
        requiredId(configId, "Config ID"),
        value,
      );
    },
  );
  handle(GJC_IPC.cycleThinking, (_event, sessionId: unknown) =>
    controller.cycleThinking(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.askSideQuestion, (_event, sessionId: unknown, question: unknown) => {
    if (typeof question !== "string" || !question.trim())
      throw new Error("Side question must be a nonempty string");
    return controller.askSideQuestion(requiredId(sessionId, "Session ID"), question);
  });
  handle(GJC_IPC.suggestNextInput, (_event, sessionId: unknown) =>
    controller.suggestNextInput(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.controlRetry, (_event, sessionId: unknown, action: unknown) => {
    if (action !== "now" && action !== "abort")
      throw new Error("Retry action must be now or abort");
    return controller.controlRetry(requiredId(sessionId, "Session ID"), action);
  });
  handle(GJC_IPC.compactSession, (_event, sessionId: unknown) =>
    controller.compactSession(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.getContextBreakdown, (_event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.getContextBreakdown) throw new AgentUnsupportedError("getContextBreakdown", id);
    return controller.getContextBreakdown(id);
  });
  handle(GJC_IPC.cancelSubagent, (_event, sessionId: unknown, subagentId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.cancelSubagent) throw new AgentUnsupportedError("cancelSubagent", id);
    return controller.cancelSubagent(id, requiredId(subagentId, "Subagent ID"));
  });
  handle(GJC_IPC.steerSubagent, (_event, sessionId: unknown, subagentId: unknown, message: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (typeof message !== "string" || !message.trim()) throw new Error("Subagent message must be a nonempty string");
    if (!controller.steerSubagent) throw new AgentUnsupportedError("steerSubagent", id);
    return controller.steerSubagent(id, requiredId(subagentId, "Subagent ID"), message);
  });
  handle(GJC_IPC.promoteQueuedMessage, (_event, sessionId: unknown, text: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (typeof text !== "string") throw new Error("Queued message must be a string");
    if (!controller.promoteQueuedMessage) throw new AgentUnsupportedError("promoteQueuedMessage", id);
    return controller.promoteQueuedMessage(id, text);
  });
  handle(GJC_IPC.removeQueuedMessage, (_event, sessionId: unknown, text: unknown, mode: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (typeof text !== "string") throw new Error("Queued message must be a string");
    if (mode !== "steer" && mode !== "followUp") throw new Error("Queue must be steer or followUp");
    if (!controller.removeQueuedMessage) throw new AgentUnsupportedError("removeQueuedMessage", id);
    return controller.removeQueuedMessage(id, text, mode);
  });
  handle(GJC_IPC.setRuntimeMode, (_event, sessionId: unknown, mode: unknown, enabled: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (mode !== "fast" && mode !== "slow" && mode !== "autoCompaction" && mode !== "autoRetry")
      throw new Error("Unknown runtime mode");
    if (typeof enabled !== "boolean") throw new Error("Runtime mode needs on or off");
    if (!controller.setRuntimeMode) throw new AgentUnsupportedError("setRuntimeMode", id);
    return controller.setRuntimeMode(id, mode, enabled);
  });
  handle(GJC_IPC.exportSessionHtml, async (event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.exportSessionHtml) throw new AgentUnsupportedError("exportSessionHtml", id);
    const name = (controller.sessionTitle(id) ?? "").replace(/[\\/:*?"<>|\r\n]+/gu, "-").trim().slice(0, 80) || "omp-session";
    const options = {
      defaultPath: path.join(app.getPath("downloads"), `${name}.html`),
      filters: [{ name: "HTML", extensions: ["html"] }],
    };
    const window = BrowserWindow.fromWebContents(event.sender);
    const choice = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (choice.canceled || !choice.filePath) return null;
    const written = await controller.exportSessionHtml(id, choice.filePath);
    shell.showItemInFolder(written);
    return written;
  });
  handle(GJC_IPC.getSessionTree, (_event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.getSessionTree) throw new AgentUnsupportedError("getSessionTree", id);
    return controller.getSessionTree(id);
  });
  handle(GJC_IPC.navigateSessionTree, (_event, sessionId: unknown, entryId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.navigateSessionTree) throw new AgentUnsupportedError("navigateSessionTree", id);
    return controller.navigateSessionTree(id, requiredId(entryId, "Entry ID"));
  });
  handle(GJC_IPC.abortUserShell, (_event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.abortUserShell) throw new AgentUnsupportedError("abortUserShell", id);
    return controller.abortUserShell(id);
  });
  handle(GJC_IPC.getSessionStats, (_event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.getSessionStats) throw new AgentUnsupportedError("getSessionStats", id);
    return controller.getSessionStats(id);
  });
  handle(GJC_IPC.getSubagentMessages, (_event, sessionId: unknown, subagentId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    if (!controller.getSubagentMessages) throw new AgentUnsupportedError("getSubagentMessages", id);
    return controller.getSubagentMessages(id, requiredId(subagentId, "Subagent ID"));
  });
  handle(
    GJC_IPC.queueFollowUp,
    (event, sessionId: unknown, input: unknown) => deliver(event, sessionId, input, "queueFollowUp"),
  );
  handle(GJC_IPC.listQueuedMessages, (_event, sessionId: unknown) =>
    controller.listQueuedMessages(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.flushQueuedNow, (_event, sessionId: unknown) =>
    controller.flushQueuedNow(requiredId(sessionId, "Session ID")),
  );
  handle(
    GJC_IPC.steerSession,
    (event, sessionId: unknown, input: unknown) => deliver(event, sessionId, input, "steerSession"),
  );
  handle(
    GJC_IPC.sendMessage,
    (event, sessionId: unknown, input: unknown) => deliver(event, sessionId, input, "sendMessage"),
  );
  handle(GJC_IPC.cancelRun, (_event, sessionId: unknown) =>
    controller.cancelRun(requiredId(sessionId, "Session ID")),
  );
  handle(
    GJC_IPC.answerQuestion,
    (
      _event,
      sessionId: unknown,
      gateId: unknown,
      submission: unknown,
      idempotencyKey: unknown,
    ) =>
      controller.answerQuestion(
        requiredId(sessionId, "Session ID"),
        requiredId(gateId, "Question ID"),
        questionSubmission(submission),
        questionIdempotencyKey(idempotencyKey),
      ),
  );
  handle(GJC_IPC.listPendingQuestions, (_event, sessionId: unknown) =>
    controller.listPendingQuestions(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.resolveToolCall, async (event, toolId: unknown, decision: unknown) => {
    const id = requiredId(toolId, "Tool call ID");
    const selected = toolDecision(decision);
    const info = controller.toolDecisionInfo(id, selected);
    if (info.requiresConfirmation)
      await security.authorizeDestructive(event, {
        message: "이 도구 실행을 허용할까요?",
        detail: info.name,
        confirmLabel: "허용",
      });
    return controller.resolveToolCall(id, selected);
  });
  handle(GJC_IPC.markSessionRead, (_event, sessionId: unknown) =>
    controller.markSessionRead(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.getDiff, async (_event, sessionId: unknown, options: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    const scope = diffScopeOf(options);
    if (scope === "turn") {
      if (!turnBaselines) throw new Error("Turn diffs are not available");
      return turnBaselines.diff(id);
    }
    const snapshot = await controller.getDiff(id);
    // every read says whether the latest turn could be read alone, so the panel knows what to offer
    return turnBaselines ? { ...snapshot, turn: turnBaselines.state(id) } : snapshot;
  });
  handle(
    GJC_IPC.readArtifact,
    (_event, sessionId: unknown, artifactId: unknown) =>
      controller.readArtifact(
        requiredId(sessionId, "Session ID"),
        requiredId(artifactId, "Artifact ID"),
      ),
  );
  handle(
    GJC_IPC.previewFile,
    (_event, sessionId: unknown, filePath: unknown) =>
      controller.previewFile(
        requiredId(sessionId, "Session ID"),
        requiredString(filePath, "File path"),
      ),
  );
  handle(GJC_IPC.listWorkspaceFiles, (_event, sessionId: unknown) =>
    controller.listWorkspaceFiles(requiredId(sessionId, "Session ID")),
  );
  // A mention leaves the renderer as a workspace-relative path and comes back as
  // the same token-backed attachment the file picker issues, so sending it goes
  // through the one lease check every attachment takes.
  handle(
    GJC_IPC.attachWorkspaceFiles,
    async (event, sessionId: unknown, paths: unknown) => {
      const id = requiredId(sessionId, "Session ID");
      const relativePaths = gitPaths(paths);
      if (relativePaths.length > 5)
        throw new Error("Attach at most 5 files per message");
      const prepared: FileAttachment[] = [];
      try {
        for (const relativePath of relativePaths) {
          try {
            const nativePath = await controller.resolveWorkspaceFile(id, relativePath);
            const attachment = await fileAttachment(nativePath, attachments, event.sender.id);
            prepared.push({ ...attachment, label: relativePath });
          } catch (error) {
            console.error(`Workspace mention attachment failed for ${relativePath}`, error);
            throw new Error(`${relativePath}: 파일을 첨부하지 못했습니다`);
          }
        }
        return prepared;
      } catch (error) {
        if (prepared.length > 0)
          attachments.revoke(event.sender.id, prepared.map((attachment) => attachment.token));
        throw error;
      }
    },
  );
  handle(GJC_IPC.getGoal, (_event, sessionId: unknown) =>
    controller.getGoal(requiredId(sessionId, "Session ID")),
  );
  handle(
    GJC_IPC.operateGoal,
    async (event, sessionId: unknown, operation: unknown) => {
      if (
        operation !== "pause" &&
        operation !== "resume" &&
        operation !== "complete" &&
        operation !== "drop"
      )
        throw new Error("Goal operation is invalid");
      const id = requiredId(sessionId, "Session ID");
      if (operation === "complete" || operation === "drop")
        await security.authorizeDestructive(event, {
          message: destructiveSlashMessage(operation === "drop" ? "goal-drop" : "goal-complete"),
          detail: controller.sessionTitle(id),
          confirmLabel: operation === "drop" ? "삭제" : "완료",
          danger: operation === "drop",
        });
      return controller.operateGoal(
        id,
        operation,
      );
    },
  );
  handle(
    GJC_IPC.endWorkflow,
    async (event, sessionId: unknown, skill: unknown) => {
      const id = requiredId(sessionId, "Session ID");
      const workflow = endableWorkflow(requiredString(skill, "Workflow skill"));
      if (!workflow) throw new Error("Workflow skill is invalid");
      await security.authorizeDestructive(event, {
        message: endWorkflowMessage(workflow),
        detail: END_WORKFLOW_DETAIL,
        confirmLabel: "끝내기",
        danger: true,
      });
      return controller.endWorkflow(id, workflow);
    },
  );
  handle(GJC_IPC.listSubagents, (_event, sessionId: unknown) =>
    controller.listSubagents(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.refreshRuntimeState, (_event, sessionId: unknown) =>
    controller.refreshRuntimeState(requiredId(sessionId, "Session ID")),
  );
  handle(GJC_IPC.reconnect, () => controller.reconnect());
  handle(GJC_IPC.getGitStatus, (_event, sessionId: unknown) =>
    controller.getGitStatus(requiredId(sessionId, "Session ID")),
  );
  handle(
    GJC_IPC.stageFiles,
    (_event, sessionId: unknown, paths: unknown) =>
      controller.stageFiles(
        requiredId(sessionId, "Session ID"),
        gitPaths(paths),
      ),
  );
  handle(
    GJC_IPC.unstageFiles,
    (_event, sessionId: unknown, paths: unknown) =>
      controller.unstageFiles(
        requiredId(sessionId, "Session ID"),
        gitPaths(paths),
      ),
  );
  handle(
    GJC_IPC.commitChanges,
    async (event, sessionId: unknown, message: unknown) => {
      const id = requiredId(sessionId, "Session ID");
      const commitMessage = requiredString(message, "Commit message");
      await security.authorizeDestructive(event, {
        message: "스테이징된 변경을 커밋할까요?",
        detail: commitMessage,
        confirmLabel: "커밋",
      });
      return controller.commitChanges(id, commitMessage);
    },
  );
  handle(GJC_IPC.pushChanges, async (event, sessionId: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    const git = await controller.getGitStatus(id).then((status) => status, () => undefined);
    // A branch with no upstream of its own gets its first push, which says where it goes.
    const target = git?.branch ? pushDestination(git) : undefined;
    await security.authorizeDestructive(event, {
      message: "커밋을 push할까요?",
      detail: target?.firstPush
        ? hostFormat("{0}에 push하고 upstream으로 연결합니다", [target.destination])
        : git?.upstream,
      confirmLabel: "Push",
    });
    return controller.pushChanges(id);
  });
  // A pull request is looked up and opened in the session's own worktree, found here from the session
  // and never from a path the window sends.
  const pullRequestWorktree = async (id: string): Promise<string> => {
    if (!pullRequests) throw new Error("Pull requests are not available");
    const worktree = await controller.sessionWorktreePath(id);
    if (!worktree) throw new Error("Pull requests require a managed Peacock worktree");
    return worktree;
  };
  handle(GJC_IPC.findPullRequest, async (_event, sessionId: unknown) => {
    const worktree = await pullRequestWorktree(requiredId(sessionId, "Session ID"));
    return pullRequests!.findPull(worktree);
  });
  handle(GJC_IPC.createPullRequest, async (event, sessionId: unknown, raw: unknown) => {
    const id = requiredId(sessionId, "Session ID");
    const input = pullRequestInput(raw);
    const worktree = await pullRequestWorktree(id);
    const found = await pullRequests!.findPull(worktree);
    if (found.state !== "ok") return found;
    const { target, pull, pushed } = found.value;
    // One that is open already is the answer; nothing is created, so nothing is asked.
    if (pull) return { state: "ok", value: pull };
    if (!pushed) return { state: "not-pushed", branch: target.branch };
    await security.authorizeDestructive(event, {
      message: "Pull request를 만들까요?",
      detail: [
        target.repo,
        `${target.base} \u2190 ${target.head}`,
        ...(target.fork ? [hostText("포크의 상위 저장소에 올립니다")] : []),
        "",
        input.title,
      ].join("\n"),
      confirmLabel: "PR 만들기",
    });
    return pullRequests!.createPull(worktree, input, target);
  });

  return () => {
    for (const channel of Object.values(GJC_IPC)) {
      if (channel !== GJC_IPC.event) ipcMain.removeHandler(channel);
    }
  };
}
