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

/**
 * A phone's reads of a session's folder on this Mac (design M6).
 *
 * A phone names a session and a path relative to its folder, never an absolute path, and gets
 * relative paths back. Every read resolves the folder and the target through symlinks and must
 * land inside the folder, with the separator, so `/proj` never admits `/proj-secret`. A link is
 * listed only while it points inside, and opened through the same checks as any path. Special
 * files are refused, and names that usually hold secrets or the repository's internals are
 * neither listed nor read. Another machine's folder is not read here at all: its files are read
 * by a command on that machine, where this Mac's checks cannot follow.
 */

/** Entries of one folder a phone is sent. */
export const REMOTE_DIRECTORY_ENTRY_LIMIT = 2000;
const RELATIVE_PATH_LIMIT = 1024;

/** Folders whose whole contents are secrets or a version control system's internals. */
const BLOCKED_DIRECTORIES = new Set([".git", ".hg", ".svn", ".ssh", ".gnupg", ".aws", ".kube", ".docker"]);
/** Files that usually hold credentials. */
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
  // Cloudflare Workers' local secrets, Yarn Berry's registry tokens, a service account's key
  ".dev.vars",
  ".yarnrc.yml",
  "credentials.json",
]);
/** Keys and certificates (an App Store Connect `AuthKey_*.p8` among them), and Terraform's variable files. */
const BLOCKED_EXTENSIONS = new Set([".pem", ".key", ".p12", ".p8", ".pfx", ".keystore", ".jks", ".ppk", ".tfvars"]);

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  // shown in an <img> only, where an SVG's scripts never run
  ".svg": "image/svg+xml",
};
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

/**
 * Whether one file or folder name is kept from a phone. Every name that starts with `.env` is (`.env.local`,
 * `.envrc`, `.env-local`, `.env_local`, examples included): a safe-looking one is not worth a leaked one.
 */
export function blockedName(name: string): boolean {
  const lower = name.toLowerCase();
  if (BLOCKED_DIRECTORIES.has(lower) || BLOCKED_FILES.has(lower)) return true;
  if (lower.startsWith(".env") || lower.endsWith(".tfvars.json")) return true;
  return BLOCKED_EXTENSIONS.has(path.extname(lower));
}

/** Whether a relative path passes through, or names, something kept from a phone. */
export function blockedPath(relative: string): boolean {
  return relative.split("/").some((segment) => segment !== "" && blockedName(segment));
}

/**
 * A path as a phone may name it: relative to the session folder, with `/`, and never climbing out.
 * `""` is the folder itself.
 */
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

/**
 * A file system call whose failure is told in the caller's words: Node's own messages name the
 * absolute path, which a phone is never sent.
 */
async function plainly<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work;
  } catch {
    throw new Error(message);
  }
}

/**
 * The real folder of a session on this Mac, or a refusal.
 *
 * A session on another machine has none here; neither has one whose folder holds a person's whole
 * life (home, Documents, Desktop, Downloads, the disk's root), which a phone does not browse.
 */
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

/** One folder inside a session's root, as a phone may see it. */
export async function listSessionDirectory(root: string, relative: string): Promise<SessionDirectoryListing> {
  if (blockedPath(relative)) throw new Error(NOT_AVAILABLE);
  const target = await realpath(path.join(root, relative)).catch(() => undefined);
  if (!target) throw new Error("Folder not found");
  if (!inside(root, target) || blockedPath(relativeTo(root, target))) throw new Error(NOT_AVAILABLE);
  const folder = await plainly(stat(target), "Folder not found");
  if (!folder.isDirectory()) throw new Error("Not a folder");
  const dirents = await plainly(readdir(target, { withFileTypes: true }), "This folder cannot be read");
  // checked again once read, as a file is once open: a folder on the way swapped for a link between the
  // check and the read would otherwise have listed wherever the link points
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
      // a link stays only while what it points at is inside the root and not kept from a phone
      const resolved = await realpath(path.join(target, dirent.name)).catch(() => undefined);
      if (!resolved || !inside(root, resolved) || blockedPath(relativeTo(root, resolved))) continue;
      const linked = await stat(resolved).catch(() => undefined);
      kind = linked?.isDirectory() ? "directory" : linked?.isFile() ? "file" : undefined;
    }
    // sockets, FIFOs and devices are not files a phone reads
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

/**
 * One file inside a session's root, as a phone may read it.
 *
 * The file is opened by its resolved path without following a final link, must be a regular file
 * no larger than the cap, and is checked again once open: a folder swapped for a link between the
 * check and the open would otherwise put a different file behind the descriptor.
 */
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
  // a PDF would need an <object>, which a phone's page does not open; its bytes stay here
  if (extension === ".pdf" || bytes.subarray(0, 8192).includes(0)) return { ...base, kind: "binary" };
  const text = new TextDecoder("utf-8").decode(bytes);
  return MARKDOWN_EXTENSIONS.has(extension)
    ? { ...base, kind: "markdown", mimeType: "text/markdown", text }
    : { ...base, kind: "text", mimeType: "text/plain", text };
}

/** An `@` mention's file list without the names a phone is not shown. */
export function remoteWorkspaceIndex(index: WorkspaceFileIndex): WorkspaceFileIndex {
  return {
    ...index,
    files: index.files.filter(
      (file) => !path.isAbsolute(file) && !file.split("/").includes("..") && !blockedPath(file),
    ),
  };
}
