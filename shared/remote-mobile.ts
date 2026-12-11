import type { AgentConfigOption } from "./agent-contract.js";

/**
 * What a phone may do to sessions besides talking to them (design M5), shared by the host and
 * the remote client so both read the same limits.
 *
 * The operations themselves are named in remote-protocol.ts with the rest; this file holds the
 * shapes and rules they carry.
 */

/** A folder a phone may start a new session in: one of this Mac's local project roots. */
export interface RemoteSessionRoot {
  /** The real path of the root, as the host resolved it; a new session starts exactly here. */
  root: string;
  /** The folder's name, for the picker. */
  name: string;
}

/** The longest session title a phone may set, in characters; a longer one is cut. */
export const REMOTE_SESSION_TITLE_LIMIT = 120;

/** The settings a phone may change on a session: its model and its effort, never its mode. */
export type RemoteConfigKind = "model" | "effort";

/**
 * Which phone-changeable setting an option is, if any.
 *
 * The category decides when a runtime gives one (GJC, omp and Antigravity do), so a mode that
 * happens to be called `model` stays a mode; an option without a category goes by its id, as the
 * composer reads it. Only a list of choices qualifies: a switch is no model or effort.
 */
export function remoteConfigKind(
  option: Pick<AgentConfigOption, "id" | "category" | "type">,
): RemoteConfigKind | undefined {
  if (option.type !== "select") return undefined;
  if (option.category !== undefined) {
    if (option.category === "model") return "model";
    if (option.category === "thought_level") return "effort";
    return undefined;
  }
  if (option.id === "model") return "model";
  if (option.id === "thinking") return "effort";
  return undefined;
}

/** The options of a session a phone is offered: its model and effort lists, nothing else. */
export function remoteConfigOptions(
  options: readonly AgentConfigOption[],
): AgentConfigOption[] {
  return options.filter((option) => remoteConfigKind(option) !== undefined);
}

/*
 * The phone's reads of this Mac's files and conversations (design M6): a session's folder,
 * its file names for an `@` mention, and the search over every conversation a phone can see.
 */

/** One entry of a session folder's listing; `path` is relative to the session's root, with `/`. */
export interface SessionFileEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
}

/** A folder inside a session's root: `directory` is its relative path, `""` for the root itself. */
export interface SessionDirectoryListing {
  directory: string;
  entries: SessionFileEntry[];
  /** The folder held more entries than a phone is sent. */
  truncated?: boolean;
}

/**
 * One file of a session's folder as a phone reads it. An image comes as a data URL a phone shows
 * in an `<img>` only (an SVG included, where no script runs); a PDF or anything else that is
 * not text comes as `binary`, without its bytes.
 */
export interface SessionFileContent {
  path: string;
  name: string;
  kind: "text" | "markdown" | "image" | "binary";
  mimeType?: string;
  size: number;
  text?: string;
  dataUrl?: string;
}

/** The longest file a phone may read, as the desktop's file panel caps it. */
export const REMOTE_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** The longest search a phone may send, in characters. */
export const REMOTE_SEARCH_QUERY_LIMIT = 200;

/** What a search covers: the messages of conversations, or the sessions themselves. */
export type RemoteSearchScope = "transcripts" | "sessions";

/** The most rows of each kind one search returns to a phone, as the desktop's dialog asks for. */
export const REMOTE_SEARCH_LIMITS: Readonly<Record<RemoteSearchScope, number>> = {
  transcripts: 40,
  sessions: 20,
};
