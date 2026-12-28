import type {
  MessageDelivery,
  TranscriptRequestSummary,
} from "../../shared/agent-contract";
import type {
  AgentSession,
  BackendConnection,
  MessageInput,
  TranscriptItem,
} from "../backend/types";
import type { MessageDeliverySessionState } from "../message-delivery";
import { t } from "../i18n";
import type { InvalidLinkReason } from "../../shared/settings-ipc";
import { agentCatalogEntry, sessionAgentKind } from "../../shared/agent-catalog";
import { matchesShortcut } from "../../shared/shortcuts";

export type CenterView =
  | "conversation"
  | "repository"
  | "projects"
  | "inbox"
  | "parallel";

export interface ShellSendOptions {
  quiet?: boolean;
  retryId?: string;
}

export type ShellSendMessage = (
  sessionId: string,
  input: MessageInput,
  options?: ShellSendOptions,
) => Promise<MessageDelivery>;

export type TranscriptPageScope =
  | { kind: "latest" }
  | { kind: "around"; id: string };

export type TranscriptPageMergeMode = "replace" | "prepend" | "tail" | "around";

export interface SessionTranscriptPageState {
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  firstId?: string;
  lastId?: string;
  scope: TranscriptPageScope;
  loadingPage: boolean;
  pageError: string;
  loadingEarlier: boolean;
  earlierError: string;
}

export const EMPTY_TRANSCRIPT_PAGE_STATE: SessionTranscriptPageState = {
  hasMoreBefore: false,
  hasMoreAfter: false,
  scope: { kind: "latest" },
  loadingPage: false,
  pageError: "",
  loadingEarlier: false,
  earlierError: "",
};

export function reconcilePageRequestIndex(
  existing: TranscriptRequestSummary[],
  incoming: TranscriptRequestSummary[],
  eventVersions: ReadonlyMap<string, number> | undefined,
  readVersion: number,
): TranscriptRequestSummary[] {
  const existingById = new Map(existing.map((request) => [request.id, request]));
  const incomingIds = new Set(incoming.map((request) => request.id));
  const requests = incoming.map((request) =>
    (eventVersions?.get(request.id) ?? 0) > readVersion
      ? existingById.get(request.id) ?? request
      : request,
  );
  for (const request of existing) {
    if (
      !incomingIds.has(request.id) &&
      (eventVersions?.get(request.id) ?? 0) > readVersion
    )
      requests.push(request);
  }
  return requests;
}

export function lastDurableUserRequest(
  items: readonly TranscriptItem[],
): Extract<TranscriptItem, { kind: "message" }> | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (
      item.kind === "message" &&
      item.role === "user" &&
      !item.id.startsWith("local-prompt-")
    )
      return item;
  }
  return undefined;
}

export function escapeCancelsRun(input: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  textEntry: boolean;
  surfaceOpen: boolean;
}): boolean {
  if (!matchesShortcut("abortRun", input)) return false;
  if (input.defaultPrevented) return false;
  if (input.textEntry) return false;
  if (input.surfaceOpen) return false;
  return true;
}

export function isTextEntryTarget(target: unknown): boolean {
  const element = target as
    | { tagName?: unknown; isContentEditable?: unknown }
    | null;
  if (!element || typeof element !== "object") return false;
  if (element.isContentEditable === true) return true;
  return (
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT"
  );
}

export function textEntryHasText(target: unknown): boolean {
  if (!isTextEntryTarget(target)) return false;
  const element = target as {
    tagName?: unknown;
    type?: unknown;
    value?: unknown;
    textContent?: unknown;
    isContentEditable?: unknown;
  };
  if (element.isContentEditable === true)
    return typeof element.textContent === "string" && element.textContent.length > 0;
  if (element.tagName === "SELECT") return false;
  if (
    element.tagName === "INPUT" &&
    ["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(String(element.type))
  )
    return false;
  return typeof element.value === "string" && element.value.length > 0;
}

export function modalDialogOpen(scope: {
  querySelector(selector: string): unknown;
}): boolean {
  return scope.querySelector('[aria-modal="true"]') !== null;
}

export function transcriptHasLiveWork(transcript: readonly TranscriptItem[]): boolean {
  return transcript.some((item) => {
    if (item.kind === "message" || item.kind === "thought")
      return item.streaming === true;
    if (item.kind === "tool") return item.status === "running";
    return false;
  });
}

export function deliverySessionState(
  session: AgentSession | undefined,
  connection: BackendConnection["state"],
): MessageDeliverySessionState | undefined {
  if (!session) return undefined;
  return {
    status: session.status,
    phase: session.phase,
    attachment: session.attachment,
    connection,
  };
}

export function isNotExecutedDelivery(
  value: MessageDelivery,
): value is Extract<MessageDelivery, { kind: "not_executed" }> {
  return typeof value !== "string" && value.kind === "not_executed";
}

export function composerTurnLive(
  session: { status?: AgentSession["status"]; phase?: AgentSession["phase"] } | null,
  transcript: readonly TranscriptItem[],
): boolean {
  if (!session) return false;
  if (session.phase === "compacting") return true;
  if (session.status === "running" || session.status === "waiting") return true;
  if (session.status === "idle" || session.status === "failed") return false;
  return transcriptHasLiveWork(transcript);
}

export function unreadBadgeCount(
  sessions: ReadonlyArray<Pick<AgentSession, "unread">>,
): number {
  return sessions.filter((session) => session.unread).length;
}

type BadgingNavigator = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export function syncAppBadge(
  count: number,
  nav: BadgingNavigator | undefined =
    typeof navigator === "undefined" ? undefined : navigator,
): void {
  if (!nav) return;
  if (typeof window !== "undefined" && window.agentControlDesktop) return;
  if (count > 0) void nav.setAppBadge?.(count).catch(() => undefined);
  else void nav.clearAppBadge?.().catch(() => undefined);
}

export function sessionAgentName(session: Pick<AgentSession, "runtime" | "agentKind">): string {
  const kind = sessionAgentKind(session);
  if (!kind) return session.runtime === "hermes" ? "Hermes" : "GJC";
  return kind === "shell" ? t("셸") : agentCatalogEntry(kind).name;
}

export function invalidLinkMessage(reason: InvalidLinkReason): string {
  if (reason.kind === "path")
    return t("링크의 경로가 없거나 폴더가 아닙니다. 절대 경로로 된 폴더여야 합니다: {path}", {
      path: reason.path,
    });
  if (reason.kind === "prompt")
    return t("링크의 첫 요청이 너무 깁니다. {limit}자까지 받을 수 있습니다.", {
      limit: reason.limit,
    });
  return t("링크가 가리키는 세션을 찾지 못했습니다.");
}
