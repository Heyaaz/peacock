import type { ToolActivity, TranscriptItem } from "../../../shared/agent-contract.js";
import {
  bounded,
  callIdPart,
  clockLabel,
  messageRow,
  noticeRow,
  record,
  resultText,
  string,
  thoughtRow,
  toolRow,
  toolSummary,
  TranscriptRows,
  type Row,
  type TranscriptParser,
} from "./transcript-records.js";

const AGENT_NAME = "Codex";

const ROW_TYPES = new Set(["response_item", "event_msg", "compacted"]);

export function codexLineMayHoldRow(line: string): boolean {
  const opening = /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"([^"]+)"/u.exec(line);
  return opening ? ROW_TYPES.has(opening[1]!) : true;
}

const SHELL_TOOLS = new Set(["exec_command", "shell", "shell_command", "local_shell", "container.exec", "unified_exec"]);
const REJECTED = /\b(?:rejected|denied|declined) by (?:the )?user\b|The user declined this tool call/iu;
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value as Row)
      .sort()
      .map((key) => [key, sorted((value as Row)[key])]),
  );
}

function sortedRecord(value: unknown): Row {
  return record(sorted(record(value)));
}

function shellScript(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts = value.filter((part): part is string => typeof part === "string");
  return parts.length >= 3 && /^-[a-z]*c$/u.test(parts[1]!) ? parts[2]! : parts.join(" ");
}

function patchInput(patch: string): Row {
  const files = [...patch.matchAll(PATCH_FILE)].map((match) => match[1]!.trim()).sort();
  return { command: patch, ...(files.length > 0 ? { file_path: files[0]!, files } : {}) };
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return resultText(value);
  const body = record(value);
  return typeof body.content === "string" ? body.content : resultText(body.content ?? body.body);
}

function itemStatus(value: unknown): ToolActivity["status"] {
  if (value === "failed") return "failed";
  if (value === "declined") return "denied";
  if (value === "in_progress" || value === "inProgress") return "running";
  return "completed";
}

interface Wrapper {
  input: string;
  timestamp: unknown;
  nested: boolean;
}

export function createCodexTranscriptParser(sessionId: string): TranscriptParser {
  const rows = new TranscriptRows(sessionId);
  const pending = new Set<string>();
  const wrappers = new Map<string, Wrapper>();
  let prompts: string[] = [];
  let sawItems = false;
  let contextTokens = 0;

  const putTool = (
    id: string,
    name: string,
    input: Row,
    timestamp: unknown,
    patch: Partial<ToolActivity> = {},
  ): void => {
    const description = typeof input.files === "object" && Array.isArray(input.files)
      ? input.files.join(", ").slice(0, 120)
      : toolSummary(name, input);
    rows.put({ ...toolRow(rows, id, name, input, description, timestamp), ...patch });
  };

  const addWrapper = (callId: string, wrapper: Wrapper, status: ToolActivity["status"], output: string): void => {
    putTool(rows.id(callIdPart(callId)), "exec", { code: wrapper.input }, wrapper.timestamp, {
      description: "exec",
      status,
      ...(output ? { output: bounded(output) } : {}),
    });
  };

  const settle = (): void => {
    for (const callId of pending)
      rows.update<ToolActivity>(rows.id(callIdPart(callId)), (tool) =>
        tool.status === "running" ? { ...tool, status: "cancelled" } : tool,
      );
    pending.clear();
    for (const [callId, wrapper] of wrappers) if (!wrapper.nested) addWrapper(callId, wrapper, "cancelled", "");
    wrappers.clear();
  };

  const pushPrompt = (key: string, text: string, timestamp: unknown): void => {
    if (!text) return;
    const id = rows.id(key);
    if (!rows.has(id)) prompts.push(id);
    rows.put(messageRow(rows, id, "user", text, timestamp));
  };

  const putItem = (callId: string, name: string, input: Row, status: ToolActivity["status"], output: string, timestamp: unknown): void => {
    const id = rows.id(callIdPart(callId));
    const extra = output ? { output: bounded(output) } : {};
    if (rows.has(id)) {
      rows.update<ToolActivity>(id, (tool) => ({ ...tool, status, ...extra }));
      return;
    }
    for (const wrapper of wrappers.values()) wrapper.nested = true;
    putTool(id, name, input, timestamp, { status, ...extra });
  };

  const rollBack = (turns: number): void => {
    if (turns <= 0 || prompts.length === 0) return;
    const from = prompts[Math.max(0, prompts.length - turns)]!;
    const items: TranscriptItem[] = rows.items();
    const at = items.findIndex((item) => item.id === from);
    if (at < 0) return;
    rows.clear();
    for (const item of items.slice(0, at)) rows.put(item);
    prompts = prompts.filter((id) => rows.has(id));
    pending.clear();
    wrappers.clear();
  };

  const completed = (item: Row, timestamp: unknown): void => {
    sawItems = true;
    const id = string(item.id);
    if (item.type === "UserMessage") {
      const content = Array.isArray(item.content) ? item.content.map(record) : [];
      const text = content
        .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
        .join("\n");
      const pictures = content.filter((part) => part.type === "image" || part.type === "local_image").length;
      const shown = text.trim() ? text : pictures === 1 ? "[image]" : pictures > 1 ? `[${pictures} images]` : "";
      pushPrompt(id ?? `user-${String(timestamp)}`, shown, timestamp);
      return;
    }
    if (!id) return;
    if (item.type === "CommandExecution") {
      putItem(id, "Bash", { command: shellScript(item.command) }, itemStatus(item.status), string(item.aggregated_output) ?? "", timestamp);
    } else if (item.type === "FileChange") {
      const files = Object.keys(record(item.changes)).sort();
      putItem(id, "Edit", files.length > 0 ? { file_path: files[0]!, files } : {}, itemStatus(item.status), string(item.stderr) ?? "", timestamp);
    } else if (item.type === "McpToolCall") {
      const output = string(record(item.error).message) ?? outputText(record(item.result));
      putItem(id, `mcp__${String(item.server)}__${String(item.tool)}`, sortedRecord(item.arguments), itemStatus(item.status), output, timestamp);
    } else if (item.type === "ImageView") {
      putItem(id, "view_image", { path: string(item.path) ?? "" }, "completed", "", timestamp);
    } else if (item.type === "WebSearch") {
      putItem(id, "web_search", { description: string(item.query) ?? "" }, "completed", "", timestamp);
    }
  };

  const event = (payload: Row, timestamp: unknown): void => {
    if (payload.type === "item_completed") {
      completed(record(payload.item), timestamp);
    } else if (payload.type === "user_message") {
      if (sawItems) return;
      const pictures =
        (Array.isArray(payload.images) ? payload.images.length : 0) +
        (Array.isArray(payload.local_images) ? payload.local_images.length : 0);
      const text = string(payload.message) ?? "";
      const shown = text.trim() ? text : pictures === 1 ? "[image]" : pictures > 1 ? `[${pictures} images]` : "";
      let key = `user-${String(timestamp)}`;
      for (let index = 2; rows.has(rows.id(key)); index += 1) key = `user-${String(timestamp)}-${index}`;
      pushPrompt(key, shown, timestamp);
    } else if (payload.type === "task_started" || payload.type === "task_complete") {
      settle();
    } else if (payload.type === "turn_aborted") {
      settle();
      const reason = string(payload.reason) ?? "interrupted";
      const content = reason === "interrupted" ? "[Request interrupted by user]" : reason;
      rows.put(noticeRow(rows, rows.id(`abort-${string(payload.turn_id) ?? String(timestamp)}`), "작업 취소됨", content, "warning", timestamp));
    } else if (payload.type === "error") {
      const message = string(payload.message)?.trim();
      if (message) rows.put(noticeRow(rows, rows.id(`error-${String(timestamp)}`), `${AGENT_NAME} 오류`, bounded(message), "warning", timestamp));
    } else if (payload.type === "token_count") {
      const total = record(record(payload.info).last_token_usage).total_tokens;
      if (typeof total === "number" && Number.isFinite(total)) contextTokens = total;
    } else if (payload.type === "thread_rolled_back") {
      rollBack(typeof payload.num_turns === "number" ? payload.num_turns : 0);
    }
  };

  const functionCall = (payload: Row, timestamp: unknown): void => {
    const callId = string(payload.call_id);
    const name = string(payload.name);
    if (!callId || !name) return;
    const raw = string(payload.arguments, payload.input) ?? "";
    if (payload.type === "custom_tool_call" && name === "exec") {
      wrappers.set(callId, { input: raw, timestamp, nested: false });
      return;
    }
    let args: Row = {};
    if (payload.type === "function_call") {
      try {
        args = record(JSON.parse(raw));
      } catch {
        args = {};
      }
    }
    const id = rows.id(callIdPart(callId));
    if (rows.has(id)) return;
    if (SHELL_TOOLS.has(name)) {
      const justification = string(args.justification);
      putTool(id, "Bash", { command: shellScript(args.cmd ?? args.command), ...(justification ? { description: justification } : {}) }, timestamp);
    } else if (name === "apply_patch") {
      putTool(id, "Edit", patchInput(string(args.input, args.patch) ?? (payload.type === "custom_tool_call" ? raw : "")), timestamp);
    } else {
      const namespace = string(payload.namespace);
      const shown = namespace && !name.startsWith("mcp__") ? `${namespace.replace(/__$/u, "")}__${name}` : name;
      putTool(id, shown, payload.type === "function_call" ? sortedRecord(args) : { input: raw }, timestamp);
    }
    pending.add(callId);
  };

  const callOutput = (payload: Row): void => {
    const callId = string(payload.call_id);
    if (!callId) return;
    const text = outputText(payload.output);
    const wrapper = wrappers.get(callId);
    if (wrapper) {
      wrappers.delete(callId);
      if (!wrapper.nested) addWrapper(callId, wrapper, text.startsWith("Script failed") ? "failed" : "completed", text);
      return;
    }
    const id = rows.id(callIdPart(callId));
    if (!rows.has(id)) return;
    pending.delete(callId);
    const refused = REJECTED.test(text.slice(0, 500));
    rows.update<ToolActivity>(id, (tool) => ({
      ...tool,
      status: tool.status !== "running" ? tool.status : refused ? "denied" : record(payload.output).success === false ? "failed" : "completed",
      ...(!tool.output && text ? { output: bounded(text) } : {}),
    }));
  };

  const response = (payload: Row, timestamp: unknown): void => {
    if (payload.type === "message") {
      if (payload.role !== "assistant" || !Array.isArray(payload.content)) return;
      const text = payload.content
        .map(record)
        .flatMap((part) => (part.type === "output_text" && typeof part.text === "string" ? [part.text] : []))
        .join("");
      if (text) rows.put(messageRow(rows, rows.id(string(payload.id) ?? `assistant-${String(timestamp)}`), "assistant", text, timestamp));
    } else if (payload.type === "reasoning") {
      const summary = Array.isArray(payload.summary) ? payload.summary.map(record) : [];
      const text = summary.flatMap((part) => (typeof part.text === "string" ? [part.text] : [])).join("\n\n");
      if (text.trim()) rows.put(thoughtRow(rows, rows.id(string(payload.id) ?? `reasoning-${String(timestamp)}`), text, timestamp));
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      functionCall(payload, timestamp);
    } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      callOutput(payload);
    } else if (payload.type === "local_shell_call") {
      const callId = string(payload.call_id, payload.id);
      if (callId) putItem(callId, "Bash", { command: shellScript(record(payload.action).command) }, itemStatus(payload.status), "", timestamp);
    } else if (payload.type === "web_search_call") {
      const query = string(record(payload.action).query) ?? "";
      putItem(string(payload.id) ?? `search-${String(timestamp)}`, "web_search", { description: query }, "completed", "", timestamp);
    }
  };

  const fold = (entry: Row): void => {
    const payload = record(entry.payload);
    const timestamp = entry.timestamp;
    if (entry.type === "event_msg") event(payload, timestamp);
    else if (entry.type === "response_item") response(payload, timestamp);
    else if (entry.type === "compacted") {
      rows.put({
        id: rows.id(`compact-${String(timestamp)}`),
        kind: "compaction",
        sessionId,
        tokensBefore: contextTokens,
        summary: string(payload.message) ?? "",
        createdAt: clockLabel(timestamp),
      });
      contextTokens = 0;
    }
  };

  return {
    write(text: string): void {
      for (const line of text.split("\n")) {
        if (line.trim().length === 0 || !codexLineMayHoldRow(line)) continue;
        let entry: unknown;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) fold(entry as Row);
      }
    },
    items: () => rows.items(),
  };
}
