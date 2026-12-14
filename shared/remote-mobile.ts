import type { AgentConfigOption } from "./agent-contract.js";


export interface RemoteSessionRoot {
  root: string;
  name: string;
}

export const REMOTE_SESSION_TITLE_LIMIT = 120;

export type RemoteConfigKind = "model" | "effort";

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

export function remoteConfigOptions(
  options: readonly AgentConfigOption[],
): AgentConfigOption[] {
  return options.filter((option) => remoteConfigKind(option) !== undefined);
}


export interface SessionFileEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
}

export interface SessionDirectoryListing {
  directory: string;
  entries: SessionFileEntry[];
  truncated?: boolean;
}

export interface SessionFileContent {
  path: string;
  name: string;
  kind: "text" | "markdown" | "image" | "binary";
  mimeType?: string;
  size: number;
  text?: string;
  dataUrl?: string;
}

export const REMOTE_FILE_MAX_BYTES = 8 * 1024 * 1024;

export const REMOTE_SEARCH_QUERY_LIMIT = 200;

export type RemoteSearchScope = "transcripts" | "sessions";

export const REMOTE_SEARCH_LIMITS: Readonly<Record<RemoteSearchScope, number>> = {
  transcripts: 40,
  sessions: 20,
};
