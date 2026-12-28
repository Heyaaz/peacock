import {
  AGENT_CATALOG,
  agentCatalogEntry,
  sessionAgentKind,
} from "./agent-catalog.js";
import type {
  AgentKindId,
  AgentSession,
  BranchSummaryActivity,
  ChatMessage,
  CompactionActivity,
  RuntimeKind,
  TranscriptItem,
} from "./agent-contract.js";


export interface HandoffSessionInput {
  sourceSessionId: string;
  targetAgentKind: AgentKindId;
}

export type HandoffDelivery =
  | { kind: "sent" }
  | { kind: "pending"; detail: string };

export interface HandoffResult {
  session: AgentSession;
  delivery: HandoffDelivery;
}

export type HandoffPromptSource = Pick<
  AgentSession,
  "id" | "title" | "workspace" | "runtime" | "agentKind"
>;

export interface HandoffPromptOptions {
  maxBytes: number;
  maxChars: number;
  maxMessages: number;
  maxMessageChars: number;
}

export const HANDOFF_PROMPT_DEFAULTS: HandoffPromptOptions = {
  maxBytes: 64_000,
  maxChars: 32_000,
  maxMessages: 16,
  maxMessageChars: 4_000,
};

const ORIGINAL_REQUEST_CHARS = 8_000;
const SUMMARY_CHARS = 8_000;
const MAX_FILES = 40;
const OMITTED = "\n\n[… 생략 …]";
const encoder = new TextEncoder();

export function handoffTargetKinds(
  source?: AgentSession | AgentKindId,
): AgentKindId[] {
  const sourceKind =
    source === undefined
      ? undefined
      : typeof source === "string"
        ? source
        : sessionAgentKind(source);
  return AGENT_CATALOG.filter((entry) => {
    if (entry.id === "shell" || entry.id === sourceKind) return false;
    if (entry.id === "gjc") return entry.capabilities.send === true;
    if (entry.chatCapabilities !== undefined)
      return entry.chatCapabilities.send === true;
    return entry.capabilities.send && entry.transcript;
  }).map((entry) => entry.id);
}

export function canHandoffFrom(
  session: Pick<AgentSession, "runtime" | "agentKind">,
): boolean {
  const kind = sessionAgentKind(session);
  if (!kind) return false;
  const entry = agentCatalogEntry(kind);
  const readsConversation =
    entry.transcript ||
    entry.chatRuntime !== undefined ||
    kind === "gjc";
  return readsConversation && handoffTargetKinds(kind).length > 0;
}

export function handoffRuntimeFor(
  kind: AgentKindId,
): Extract<RuntimeKind, "gjc" | "omp-rpc" | "antigravity-acp" | "herdr"> {
  if (kind === "gjc") return "gjc";
  if (kind === "omp") return "omp-rpc";
  if (kind === "antigravity") return "antigravity-acp";
  if (kind === "claude" || kind === "codex") return "herdr";
  throw new Error(`${agentCatalogEntry(kind).name} cannot receive a handoff`);
}

export function buildHandoffPrompt(
  source: HandoffPromptSource,
  items: readonly TranscriptItem[],
  targetName: string,
  options: Partial<HandoffPromptOptions> = {},
): string {
  const limits: HandoffPromptOptions = { ...HANDOFF_PROMPT_DEFAULTS, ...options };
  const sourceKind = sessionAgentKind(source);
  const sourceName = sourceKind ? agentCatalogEntry(sourceKind).name : "unknown";
  const messages = items.filter(
    (item): item is ChatMessage =>
      item.kind === "message" && item.content.trim().length > 0,
  );
  const firstUser = messages.find((message) => message.role === "user");
  const summary = latestSummary(items);
  const files = touchedFiles(items);
  const recentCandidates = messages.filter(
    (message) => message.id !== firstUser?.id,
  );
  const recent = (
    recentCandidates.length > 0 ? recentCandidates : messages
  ).slice(-limits.maxMessages);

  let original = firstUser
    ? clip(firstUser.content, ORIGINAL_REQUEST_CHARS)
    : "";
  let summaryText = summary ? clip(summary, SUMMARY_CHARS) : "";
  let fileList = files;

  const render = (recentMessages: readonly ChatMessage[]): string => {
    const header = [
      "# 이어받은 작업",
      "",
      "다른 코딩 에이전트가 하던 작업을 이어받습니다.",
      `- 이전 에이전트: ${sourceName}`,
      `- 이전 세션: ${source.title.trim() || source.id} (${source.id})`,
      `- 작업 폴더: ${source.workspace}`,
      `- 이어받는 에이전트: ${targetName}`,
    ].join("\n");
    const originalSection = original
      ? `## 원래 요청\n\n${original}`
      : "";
    const summarySection = summaryText
      ? `## 이전 대화 요약\n\n${summaryText}`
      : "";
    const filesSection = fileList.length
      ? `## 건드린 파일\n\n${fileList.map((file) => `- ${file}`).join("\n")}`
      : "";
    const conversation = recentMessages.length
      ? `## 최근 대화\n\n${recentMessages
          .map((message) => {
            const label = message.role === "user" ? "사용자" : "어시스턴트";
            return `### ${label}\n\n${clip(message.content, limits.maxMessageChars)}`;
          })
          .join("\n\n")}`
      : "";
    const instruction = [
      "## 지시",
      "",
      "위 맥락을 이어서 작업하세요. 먼저 작업 폴더의 현재 상태와 Git 변경을 확인하고,",
      "남은 일을 정리한 뒤 진행하세요. 위에 없는 세부 내용은 폴더의 파일과 Git 기록에서 확인하세요.",
    ].join("\n");
    return [
      header,
      originalSection,
      summarySection,
      filesSection,
      conversation,
      instruction,
    ]
      .filter(Boolean)
      .join("\n\n");
  };

  let text = render(recent);
  while (recent.length > 1 && overBudget(text, limits)) {
    recent.splice(0, 1);
    text = render(recent);
  }
  if (overBudget(text, limits)) {
    original = clip(original, 2_000);
    text = render(recent);
  }
  if (overBudget(text, limits)) {
    summaryText = clip(summaryText, 2_000);
    text = render(recent);
  }
  if (overBudget(text, limits)) {
    fileList = fileList.slice(0, 10);
    text = render(recent);
  }
  if (overBudget(text, limits)) {
    fileList = [];
    text = render(recent);
  }
  if (overBudget(text, limits) && recent.length > 0) {
    recent.splice(0, recent.length - 1, {
      ...recent[recent.length - 1]!,
      content: clip(recent[recent.length - 1]!.content, 500),
    });
    text = render(recent);
  }
  return overBudget(text, limits) ? hardClip(text, limits) : text;
}

export function hasHandoffConversation(
  items: readonly TranscriptItem[],
): boolean {
  return items.some(
    (item) => item.kind === "message" && item.content.trim().length > 0,
  );
}

function latestSummary(items: readonly TranscriptItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "compaction")
      return (item as CompactionActivity).summary.trim() || undefined;
    if (item.kind === "branch_summary")
      return (item as BranchSummaryActivity).summary.trim() || undefined;
  }
  return undefined;
}

function touchedFiles(items: readonly TranscriptItem[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const path = item.targetPath?.trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    files.push(path);
    if (files.length >= MAX_FILES) break;
  }
  return files;
}

function clip(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}${OMITTED}`;
}

function overBudget(text: string, limits: HandoffPromptOptions): boolean {
  return (
    text.length > limits.maxChars ||
    encoder.encode(text).length > limits.maxBytes
  );
}

function hardClip(text: string, limits: HandoffPromptOptions): string {
  let kept = text;
  while (
    kept.length > 0 &&
    (kept.length + OMITTED.length > limits.maxChars ||
      encoder.encode(kept + OMITTED).length > limits.maxBytes)
  ) {
    const next = Math.floor(kept.length * 0.9);
    kept = kept.slice(0, next === kept.length ? kept.length - 1 : next);
  }
  return `${kept.trimEnd()}${OMITTED}`;
}
