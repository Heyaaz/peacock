import type { ChatMessage } from "../../shared/agent-contract";
import { clockLabel } from "../../shared/omp-rpc/transcript-records";
import { nativeClaudeTranscript, nativeClaudeTranscriptItems } from "./native-bridge";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(record)
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n\n");
}

export function parseClaudeTranscript(text: string, sessionId: string): ChatMessage[] {
  const items: ChatMessage[] = [];
  let index = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = record(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (entry.isSidechain === true || entry.isMeta === true) continue;
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const message = record(entry.message);
    const role = message.role === "assistant" || entry.type === "assistant" ? "assistant" : "user";
    const content = messageText(message.content).trim();
    if (!content) continue;
    if (role === "user" && /^<(command-name|local-command-stdout|command-message)>/u.test(content)) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    index += 1;
    items.push({
      id: `${sessionId}:claude-${typeof entry.uuid === "string" ? entry.uuid : index}`,
      kind: "message",
      sessionId,
      role,
      content,
      createdAt: clockLabel(Number.isFinite(at) ? at : Date.now()),
    });
  }
  return items;
}

export async function readClaudeTerminalTranscript(path: string, sessionId: string): Promise<ChatMessage[]> {
  if (typeof nativeClaudeTranscriptItems === "function") {
    const items = await nativeClaudeTranscriptItems(path, sessionId);
    if (Array.isArray(items)) return items.filter((item): item is ChatMessage => item.kind === "message");
  }
  return parseClaudeTranscript(await nativeClaudeTranscript(path), sessionId);
}
