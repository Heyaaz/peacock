import { invoke } from "@tauri-apps/api/core";
import type { FileAttachment } from "../../shared/agent-contract";
import {
  TERMINAL_PASTE_IMAGE_EXTENSIONS,
  TERMINAL_PASTE_IMAGE_MAX_BYTES,
} from "../../shared/terminal-ipc";

export const WORKSPACE_ATTACH_LIMIT = 5;
const MAX_RELATIVE_PATH = 4096;
const BASE64_CHUNK = 0x8000;

export interface NativeWorkspaceAttachment extends FileAttachment {
  nativePath: string;
}

interface NativeWorkspaceFileInfo {
  path?: unknown;
  name?: unknown;
  mimeType?: unknown;
  size?: unknown;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  return btoa(binary);
}

function checkedRelativePaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length > 500) throw new Error("Workspace paths must be a bounded array");
  return paths.map((entry) => {
    if (
      typeof entry !== "string" ||
      !entry.trim() ||
      entry.length > MAX_RELATIVE_PATH ||
      [...entry].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      })
    )
      throw new Error("Workspace path must be a bounded path");
    return entry.trim();
  });
}

export async function nativeAttachWorkspaceFiles(
  workspace: string,
  paths: unknown,
  invokeNative: typeof invoke = invoke,
): Promise<NativeWorkspaceAttachment[]> {
  const relativePaths = checkedRelativePaths(paths);
  if (relativePaths.length > WORKSPACE_ATTACH_LIMIT)
    throw new Error("Attach at most " + WORKSPACE_ATTACH_LIMIT + " files per message");
  const attachments: NativeWorkspaceAttachment[] = [];
  for (const relativePath of relativePaths) {
    let info: NativeWorkspaceFileInfo;
    try {
      info = await invokeNative<NativeWorkspaceFileInfo>("native_workspace_file_info", {
        workspace,
        relativePath,
      });
    } catch (error) {
      console.error("Workspace mention attachment failed for " + relativePath, error);
      throw new Error(relativePath + ": 파일을 첨부하지 못했습니다");
    }
    if (
      typeof info?.path !== "string" ||
      typeof info.name !== "string" ||
      typeof info.mimeType !== "string" ||
      typeof info.size !== "number"
    )
      throw new Error(relativePath + ": 파일을 첨부하지 못했습니다");
    attachments.push({
      id: "native-workspace-" + crypto.randomUUID(),
      name: info.name,
      mimeType: info.mimeType,
      size: info.size,
      token: "native-workspace-" + crypto.randomUUID(),
      label: relativePath,
      nativePath: info.path,
    });
  }
  return attachments;
}

const originalPaths = new WeakMap<File, string>();

export function originalPathOf(file: File): string | undefined {
  return originalPaths.get(file);
}

export async function nativePickFiles(invokeNative: typeof invoke = invoke): Promise<string[]> {
  const raw = await invokeNative<unknown>("native_pick_files");
  if (!Array.isArray(raw) || raw.some((path) => typeof path !== "string"))
    throw new Error("Picked files response is invalid");
  return raw as string[];
}

export async function nativeReadDroppedFile(
  path: string,
  invokeNative: typeof invoke = invoke,
  asFile = false,
): Promise<File> {
  const raw = await invokeNative<unknown>("native_read_dropped_file", { path, ...(asFile ? { asFile } : {}) });
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  if (
    !value ||
    typeof value.name !== "string" ||
    typeof value.mimeType !== "string" ||
    typeof value.data !== "string"
  )
    throw new Error("Dropped file response is invalid");
  const binary = atob(value.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const file = new File([bytes], value.name, { type: value.mimeType });
  originalPaths.set(file, path);
  return file;
}

export async function nativeSaveCsv(
  name: string,
  content: string,
  invokeNative: typeof invoke = invoke,
): Promise<boolean> {
  return (await invokeNative<unknown>("native_save_csv", { name, content })) === true;
}

export async function nativeSavePastedImage(
  mimeType: unknown,
  data: unknown,
  invokeNative: typeof invoke = invoke,
): Promise<string> {
  if (
    typeof mimeType !== "string" ||
    !Object.prototype.hasOwnProperty.call(TERMINAL_PASTE_IMAGE_EXTENSIONS, mimeType)
  )
    throw new Error("Pasted image type is not supported");
  let bytes: Uint8Array;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else throw new Error("Pasted image data is invalid");
  if (bytes.byteLength > TERMINAL_PASTE_IMAGE_MAX_BYTES) throw new Error("Pasted image is too large");
  if (bytes.byteLength === 0) throw new Error("Pasted image is empty");
  const saved = await invokeNative<unknown>("native_save_pasted_image", {
    mimeType,
    data: bytesToBase64(bytes),
  });
  if (typeof saved !== "string" || !saved.startsWith("/"))
    throw new Error("Pasted image could not be saved");
  return saved;
}
