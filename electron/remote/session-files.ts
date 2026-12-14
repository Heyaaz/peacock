import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { WorkspaceFileIndex } from "../../shared/agent-contract.js";
import {
  REMOTE_FILE_MAX_BYTES,
  type SessionDirectoryListing,
  type SessionFileContent,
  type SessionFileEntry,
} from "../../shared/remote-mobile.js";
import { broadFolders, isBroadWorkspace } from "../workspace-scope.js";
import type { RemoteOperationsHost } from "./operations.js";


export const REMOTE_DIRECTORY_ENTRY_LIMIT = 2000;
const RELATIVE_PATH_LIMIT = 1024;

const BLOCKED_DIRECTORIES = new Set([".git", ".hg", ".svn", ".ssh", ".gnupg", ".aws", ".kube", ".docker"]);
const BLOCKED_FILES = new Set([
  ".npmrc",
  ".netrc",
  ".pgpass",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".dev.vars",
  ".yarnrc.yml",
  "credentials.json",
]);
const BLOCKED_EXTENSIONS = new Set([".pem", ".key", ".p12", ".p8", ".pfx", ".keystore", ".jks", ".ppk", ".tfvars"]);

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

export function blockedName(name: string): boolean {
  const lower = name.toLowerCase();
  if (BLOCKED_DIRECTORIES.has(lower) || BLOCKED_FILES.has(lower)) return true;
  if (lower.startsWith(".env") || lower.endsWith(".tfvars.json")) return true;
  return BLOCKED_EXTENSIONS.has(path.extname(lower));
}

export function blockedPath(relative: string): boolean {
  return relative.split("/").some((segment) => segment !== "" && blockedName(segment));
}

export function sessionRelativePath(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string") throw new Error("Path must be text");
  if (
    value.length > RELATIVE_PATH_LIMIT ||
    /[\0\r\n\\]/u.test(value) ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value)
  )
    throw new Error("Path must be relative to the session folder");
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) throw new Error("Path must stay inside the session folder");
  return segments.join("/");
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

function relativeTo(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

const NOT_AVAILABLE = "This path is not available on remote devices";

async function plainly<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work;
  } catch {
    throw new Error(message);
  }
}

export async function sessionRoot(
  host: Pick<RemoteOperationsHost, "listSessions">,
  sessionId: string,
): Promise<string> {
  const session = (await host.listSessions()).find((candidate) => candidate.id === sessionId);
  if (!session) throw new Error("Session not found");
  if (session.machineId) throw new Error("Files of another machine are not available on remote devices");
  if (!session.workspace || !path.isAbsolute(session.workspace))
    throw new Error("This session has no folder on this Mac");
  const root = await realpath(session.workspace).catch(() => undefined);
  const info = root === undefined ? undefined : await stat(root).catch(() => undefined);
  if (!root || !info?.isDirectory()) throw new Error("This session's folder is missing");
  if (isBroadWorkspace(root, broadFolders(homedir())))
    throw new Error("This session works in a folder too broad to browse from a remote device");
  return root;
}

export async function listSessionDirectory(root: string, relative: string): Promise<SessionDirectoryListing> {
  if (blockedPath(relative)) throw new Error(NOT_AVAILABLE);
  const target = await realpath(path.join(root, relative)).catch(() => undefined);
  if (!target) throw new Error("Folder not found");
  if (!inside(root, target) || blockedPath(relativeTo(root, target))) throw new Error(NOT_AVAILABLE);
  const folder = await plainly(stat(target), "Folder not found");
  if (!folder.isDirectory()) throw new Error("Not a folder");
  const dirents = await plainly(readdir(target, { withFileTypes: true }), "This folder cannot be read");
  const again = await realpath(path.join(root, relative)).catch(() => undefined);
  const current = again === undefined ? undefined : await stat(again).catch(() => undefined);
  if (again !== target || current?.dev !== folder.dev || current?.ino !== folder.ino)
    throw new Error("The folder changed while it was being read");
  const entries: SessionFileEntry[] = [];
  for (const dirent of dirents) {
    if (blockedName(dirent.name)) continue;
    let kind: SessionFileEntry["kind"] | undefined;
    if (dirent.isDirectory()) kind = "directory";
    else if (dirent.isFile()) kind = "file";
    else if (dirent.isSymbolicLink()) {
      const resolved = await realpath(path.join(target, dirent.name)).catch(() => undefined);
      if (!resolved || !inside(root, resolved) || blockedPath(relativeTo(root, resolved))) continue;
      const linked = await stat(resolved).catch(() => undefined);
      kind = linked?.isDirectory() ? "directory" : linked?.isFile() ? "file" : undefined;
    }
    if (!kind) continue;
    entries.push({ name: dirent.name, path: relative ? `${relative}/${dirent.name}` : dirent.name, kind });
  }
  entries.sort(
    (left, right) =>
      Number(left.kind === "file") - Number(right.kind === "file") || left.name.localeCompare(right.name),
  );
  const truncated = entries.length > REMOTE_DIRECTORY_ENTRY_LIMIT;
  return {
    directory: relative,
    entries: truncated ? entries.slice(0, REMOTE_DIRECTORY_ENTRY_LIMIT) : entries,
    ...(truncated ? { truncated } : {}),
  };
}

export async function readSessionFile(root: string, relative: string): Promise<SessionFileContent> {
  if (!relative) throw new Error("Choose a file");
  if (blockedPath(relative)) throw new Error(NOT_AVAILABLE);
  const target = await realpath(path.join(root, relative)).catch(() => undefined);
  if (!target) throw new Error("File not found");
  if (!inside(root, target) || target === root || blockedPath(relativeTo(root, target)))
    throw new Error(NOT_AVAILABLE);
  const handle = await plainly(
    open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)),
    "This file cannot be read",
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Only regular files can be read from a remote device");
    if (info.size > REMOTE_FILE_MAX_BYTES) throw new Error("This file is too large to read on a remote device");
    const again = await realpath(target).catch(() => undefined);
    const current = again === undefined ? undefined : await stat(again).catch(() => undefined);
    if (again !== target || current?.dev !== info.dev || current?.ino !== info.ino)
      throw new Error("The file changed while it was being read");
    const bytes = await plainly(handle.readFile(), "This file cannot be read");
    if (bytes.byteLength > REMOTE_FILE_MAX_BYTES) throw new Error("This file is too large to read on a remote device");
    return sessionFileContent(relative, bytes);
  } finally {
    await handle.close();
  }
}

function sessionFileContent(relative: string, bytes: Buffer): SessionFileContent {
  const name = path.posix.basename(relative);
  const extension = path.extname(name).toLowerCase();
  const base = { path: relative, name, size: bytes.byteLength };
  const image = IMAGE_TYPES[extension];
  if (image) return { ...base, kind: "image", mimeType: image, dataUrl: `data:${image};base64,${bytes.toString("base64")}` };
  if (extension === ".pdf" || bytes.subarray(0, 8192).includes(0)) return { ...base, kind: "binary" };
  const text = new TextDecoder("utf-8").decode(bytes);
  return MARKDOWN_EXTENSIONS.has(extension)
    ? { ...base, kind: "markdown", mimeType: "text/markdown", text }
    : { ...base, kind: "text", mimeType: "text/plain", text };
}

export function remoteWorkspaceIndex(index: WorkspaceFileIndex): WorkspaceFileIndex {
  return {
    ...index,
    files: index.files.filter(
      (file) => !path.isAbsolute(file) && !file.split("/").includes("..") && !blockedPath(file),
    ),
  };
}
