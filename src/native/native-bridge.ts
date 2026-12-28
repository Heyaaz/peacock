import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  DiffSnapshot,
  GeneratedFilePreview,
  GitStatusSnapshot,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import type { WorkspaceInspection } from "../../shared/settings-ipc";
import type { AgentLaunchOptions } from "../../shared/agent-launch";
import { parseNativeEvents, parseNativeSession, type NativeEvent, type NativeSession } from "./native-state";

export const NATIVE_EVENT_NAME = "native:event";

export type NativeExtensionResponse =
  | { kind: "value"; value: string }
  | { kind: "confirmed"; confirmed: boolean }
  | { kind: "cancelled" }
  | { kind: "payload"; payload: Record<string, unknown> };

export type NativeRpcFrame = Record<string, unknown> & { type: string };

export interface NativePromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export function parseNativeError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as { message?: unknown };
      if (parsed && typeof parsed.message === "string" && parsed.message) {
        return new Error(parsed.message);
      }
    } catch {
      return new Error(error);
    }
    return new Error(error);
  }
  return new Error(String(error));
}

export function nativeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) {
    return parseNativeError(error).message || error;
  }
  return fallback;
}

export async function nativeWorkspace(): Promise<string> {
  const raw = await invoke<unknown>("native_workspace");
  return typeof raw === "string" ? raw : "";
}

export async function startNativeSession(
  cwd: string | null,
  resumeFile?: string | null,
  sessionId?: string | null,
  launch?: AgentLaunchOptions,
  modelPreset?: string | null,
  executable?: string | null,
  readOnly?: string,
): Promise<NativeSession> {
  const raw = await invoke<unknown>("native_start", {
    cwd,
    resumeFile: resumeFile ?? null,
    sessionId: sessionId ?? null,
    approvalMode: launch?.permissionMode ?? null,
    model: launch?.model ?? null,
    ...(modelPreset ? { modelPreset } : {}),
    ...(executable ? { executable } : {}),
    ...(readOnly ? { readOnly } : {}),
  });
  const session = parseNativeSession(raw);
  if (!session) throw new Error("native_start returned an invalid session");
  return session;
}

export async function sendNativePrompt(
  sessionId: string,
  message: string,
  streamingBehavior?: "steer" | "followUp",
  images?: NativePromptImage[],
): Promise<void> {
  await invoke<unknown>("native_send", {
    sessionId,
    message,
    streamingBehavior: streamingBehavior ?? null,
    images: images && images.length > 0 ? images : null,
  });
}

export async function callNativeRpc<T = unknown>(
  sessionId: string,
  frame: NativeRpcFrame,
  timeoutMs?: number,
): Promise<T> {
  try {
    return await invoke<T>("native_rpc", {
      sessionId,
      frame,
      timeoutMs: timeoutMs ?? null,
    });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function writeNativeFrame(
  sessionId: string,
  frame: NativeRpcFrame,
): Promise<void> {
  try {
    await invoke<unknown>("native_write_frame", { sessionId, frame });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function abortNativeSession(sessionId: string): Promise<void> {
  await invoke<unknown>("native_abort", { sessionId });
}

export async function stopNativeSession(sessionId: string): Promise<void> {
  await invoke<unknown>("native_stop", { sessionId });
}

export async function respondNativeExtension(
  sessionId: string,
  id: string,
  response: NativeExtensionResponse,
): Promise<void> {
  let value: string | null = null;
  let confirmed: boolean | null = null;
  let cancelled = false;
  let payload: Record<string, unknown> | null = null;
  if (response.kind === "value") value = response.value;
  else if (response.kind === "confirmed") confirmed = response.confirmed;
  else if (response.kind === "payload") payload = response.payload;
  else cancelled = true;
  await invoke<unknown>("native_extension_response", {
    sessionId,
    id,
    value,
    confirmed,
    cancelled,
    payload,
  });
}

export async function listenNativeEvents(handler: (event: NativeEvent) => void): Promise<UnlistenFn> {
  return listen<unknown>(NATIVE_EVENT_NAME, (event) => {
    for (const parsed of parseNativeEvents(event.payload)) handler(parsed);
  });
}

export async function nativeStoreRead(name: string): Promise<string | null> {
  const raw = await invoke<unknown>("native_store_read", { name });
  if (raw === null || typeof raw === "string") return raw;
  throw new Error(`Invalid native storage response: ${name}`);
}

export async function nativeStoreWrite(name: string, content: string): Promise<void> {
  await invoke<void>("native_store_write", { name, content });
}

export async function nativeDataDir(): Promise<string> {
  try {
    const raw = await invoke<unknown>("native_data_dir");
    return typeof raw === "string" ? raw : "";
  } catch {
    return "";
  }
}

export async function nativeRevealDataFolder(): Promise<void> {
  await invoke<unknown>("native_reveal_data_folder").catch(() => undefined);
}

export async function nativeSmokeMode(): Promise<boolean> {
  return invoke<boolean>("native_smoke_mode").catch(() => false);
}

export async function nativeDiscardAttachments(paths: readonly string[]): Promise<number> {
  if (paths.length === 0) return 0;
  try {
    const raw = await invoke<unknown>("native_discard_attachments", { paths: [...paths] });
    return typeof raw === "number" ? raw : 0;
  } catch (error) {
    throw parseNativeError(error);
  }
}

export type NativeTurnSnapshot =
  | { kind: "tree"; tree: string }
  | { kind: "unavailable"; reason: "not-git" | "too-large"; detail?: string };

export async function nativeTurnSnapshot(workspace: string): Promise<NativeTurnSnapshot> {
  let raw: unknown;
  try {
    raw = await invoke<unknown>("native_turn_snapshot", { workspace });
  } catch (error) {
    throw parseNativeError(error);
  }
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (record.kind === "tree" && typeof record.tree === "string" && /^[0-9a-f]{40,64}$/u.test(record.tree))
    return { kind: "tree", tree: record.tree };
  if (record.kind === "unavailable" && (record.reason === "not-git" || record.reason === "too-large"))
    return {
      kind: "unavailable",
      reason: record.reason,
      ...(typeof record.detail === "string" && record.detail ? { detail: record.detail } : {}),
    };
  throw new Error("native_turn_snapshot returned an invalid snapshot");
}

export async function nativeClaudeTranscript(path: string): Promise<string> {
  try {
    const raw = await invoke<unknown>("native_claude_transcript_read", { path });
    if (typeof raw !== "string") throw new Error("Claude transcript read returned no text");
    return raw;
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function nativeClaudeTranscriptItems(
  path: string,
  sessionId: string,
): Promise<TranscriptItem[]> {
  try {
    const raw = await invoke<unknown>("native_claude_transcript_items", { path, sessionId });
    if (!Array.isArray(raw)) throw new Error("Claude transcript parse returned invalid items");
    return raw as TranscriptItem[];
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function nativeOmpSessionRead(path: string): Promise<string> {
  try {
    const raw = await invoke<unknown>("native_omp_session_read", { path });
    if (typeof raw !== "string") throw new Error("omp session file read returned no text");
    return raw;
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function nativeOmpSessionItems(
  path: string,
  sessionId: string,
): Promise<TranscriptItem[]> {
  try {
    const raw = await invoke<unknown>("native_omp_session_items", { path, sessionId });
    if (!Array.isArray(raw)) throw new Error("omp session parse returned invalid items");
    return raw as TranscriptItem[];
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function nativeOmpSessionPage(
  path: string,
  sessionId: string,
  request?: TranscriptPageRequest,
): Promise<TranscriptPage> {
  try {
    const raw = await invoke<unknown>("native_omp_session_page", {
      path,
      sessionId,
      beforeId: request?.beforeId ?? null,
      aroundId: request?.aroundId ?? null,
    });
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { items?: unknown }).items)) {
      throw new Error("omp session page parse returned invalid page");
    }
    return raw as TranscriptPage;
  } catch (error) {
    throw parseNativeError(error);
  }
}

export interface NativeRepoRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export async function nativeRepoRun(
  program: "git" | "gh",
  args: readonly string[],
  cwd: string,
  timeoutMs?: number,
): Promise<NativeRepoRunResult> {
  let raw: unknown;
  try {
    raw = await invoke<unknown>("native_repo_run", {
      program,
      args: [...args],
      cwd,
      timeoutMs: timeoutMs ?? null,
      keepTail: null,
    });
  } catch (error) {
    throw parseNativeError(error);
  }
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    stdout: typeof record.stdout === "string" ? record.stdout : "",
    stderr: typeof record.stderr === "string" ? record.stderr : "",
    code: typeof record.code === "number" ? record.code : 1,
  };
}

export async function nativeSaveAttachment(
  name: string,
  extension: string | null,
  data: string,
): Promise<string> {
  const raw = await invoke<unknown>("native_save_attachment", { name, extension, data });
  if (typeof raw !== "string") throw new Error("Attachment storage returned no path");
  return raw;
}

export async function nativeInspectWorkspace(workspace: string): Promise<WorkspaceInspection> {
  const raw = await invoke<unknown>("native_inspect_workspace", { workspace });
  if (!raw || typeof raw !== "object") return { broad: false, git: false };
  const record = raw as Record<string, unknown>;
  const root = record.newSessionWorktreeRoot;
  return {
    broad: record.broad === true,
    git: record.git === true,
    ...(typeof root === "string" ? { newSessionWorktreeRoot: root } : {}),
  };
}

export async function nativeWorkspaceFiles(
  workspace: string,
  limit?: number,
): Promise<WorkspaceFileIndex> {
  const raw = await invoke<unknown>("native_workspace_files", {
    workspace,
    limit: limit ?? null,
  });
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const files = Array.isArray(record.files)
    ? record.files.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    files,
    truncated: record.truncated === true,
    source: record.source === "git" ? "git" : "scan",
  };
}

export async function nativePreviewFile(
  workspace: string,
  filePath: string,
): Promise<GeneratedFilePreview> {
  const raw = await invoke<GeneratedFilePreview>("native_preview_file", {
    workspace,
    filePath,
  });
  return raw;
}

export async function nativeGitStatus(workspace: string): Promise<GitStatusSnapshot> {
  return invoke<GitStatusSnapshot>("native_git_status", { workspace });
}

export async function nativeGitDiff(sessionId: string, workspace: string): Promise<DiffSnapshot> {
  const raw = await invoke<Omit<DiffSnapshot, "refreshedAt">>("native_git_diff", {
    sessionId,
    workspace,
  });
  return { ...raw, refreshedAt: new Date().toISOString() };
}

export async function nativeGitStage(workspace: string, paths: string[]): Promise<GitStatusSnapshot> {
  return invoke<GitStatusSnapshot>("native_git_stage", { workspace, paths });
}

export async function nativeGitUnstage(workspace: string, paths: string[]): Promise<GitStatusSnapshot> {
  return invoke<GitStatusSnapshot>("native_git_unstage", { workspace, paths });
}

export async function nativeGitCommit(workspace: string, message: string): Promise<GitStatusSnapshot> {
  return invoke<GitStatusSnapshot>("native_git_commit", { workspace, message });
}

export async function nativeGitPush(workspace: string): Promise<GitStatusSnapshot> {
  return invoke<GitStatusSnapshot>("native_git_push", { workspace });
}

export async function nativeOmpConfig(args: string[], cwd?: string): Promise<string> {
  return invoke<string>("native_omp_config", {
    args,
    cwd: cwd ?? null,
  });
}

export async function nativeOmpVersion(): Promise<string> {
  return invoke<string>("native_omp_version");
}

export async function nativePrFind(workspace: string): Promise<unknown> {
  return invoke<unknown>("native_pr_find", { workspace });
}

export async function nativePrCreate(
  workspace: string,
  title: string,
  body: string,
  confirmed?: unknown,
): Promise<unknown> {
  return invoke<unknown>("native_pr_create", {
    workspace,
    title,
    body,
    ...(confirmed === undefined ? {} : { confirmed }),
  });
}

export async function nativeResolveWorkspaceFile(
  workspace: string,
  relativePath: string,
): Promise<string> {
  return invoke<string>("native_resolve_workspace_file", {
    workspace,
    relativePath,
  });
}

export async function nativeFindExecutable(name: string): Promise<string | null> {
  const raw = await invoke<unknown>("native_find_executable", { name }).catch(() => null);
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export async function nativeProgramVersion(
  program: string,
  args: string[],
): Promise<string | null> {
  const raw = await invoke<unknown>("native_program_version", { program, args }).catch(() => null);
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export async function nativeGjcJson(args: string[], cwd?: string): Promise<string> {
  try {
    return await invoke<string>("native_gjc_json", { args, cwd: cwd ?? null });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function nativeGjcStatsDbPath(): Promise<string | null> {
  const raw = await invoke<unknown>("native_gjc_stats_db_path").catch(() => null);
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export async function nativeSqliteJson<T = unknown>(dbPath: string, sql: string): Promise<T> {
  try {
    return await invoke<T>("native_sqlite_json", { dbPath, sql });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export interface NativeSessionTextItem {
  itemId: string;
  role: string;
  text: string;
}

export interface NativeSessionText {
  title: string;
  items: NativeSessionTextItem[];
}

export async function nativeSessionText(path: string): Promise<NativeSessionText> {
  try {
    const raw = await invoke<unknown>("native_session_text", { path });
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const items = Array.isArray(record.items)
      ? record.items.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const item = entry as Record<string, unknown>;
          if (typeof item.itemId !== "string" || typeof item.role !== "string") return [];
          return [
            {
              itemId: item.itemId,
              role: item.role,
              text: typeof item.text === "string" ? item.text : "",
            },
          ];
        })
      : [];
    return {
      title: typeof record.title === "string" ? record.title : "",
      items,
    };
  } catch (error) {
    throw parseNativeError(error);
  }
}

export interface NativeLinkPreview {
  url: string;
  title: string;
  description: string;
  siteName: string;
  image?: string;
}

export async function nativeLinkPreview(url: string): Promise<NativeLinkPreview> {
  try {
    const raw = await invoke<unknown>("native_link_preview", { url });
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const previewUrl = typeof record.url === "string" ? record.url : url;
    const image = typeof record.image === "string" ? record.image : undefined;
    return {
      url: previewUrl,
      title: typeof record.title === "string" ? record.title : previewUrl,
      description: typeof record.description === "string" ? record.description : "",
      siteName: typeof record.siteName === "string" ? record.siteName : "",
      ...(image ? { image } : {}),
    };
  } catch (error) {
    throw parseNativeError(error);
  }
}
