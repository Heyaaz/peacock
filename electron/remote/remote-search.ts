import type { GlobalSearchResult } from "../../shared/productivity-ipc.js";
import type { RemoteOperationName } from "../../shared/remote-protocol.js";
import {
  REMOTE_SEARCH_LIMITS,
  REMOTE_SEARCH_QUERY_LIMIT,
  type RemoteSearchScope,
} from "../../shared/remote-mobile.js";
import type { SessionSearchHit } from "../../shared/session-search.js";
import type { RemoteOperationParams, RemoteOperationsHost } from "./operations.js";

/**
 * The conversation search a phone may run (design M6), and the query strings of the phone's reads.
 *
 * The search index covers every session the desktop ever indexed, shells and hidden sessions
 * among them, and returns their titles, folders and words. A phone gets only rows of sessions it
 * can see now: the index is asked for more than the phone wants, the rows are filtered, and only
 * then cut to the phone's limit, so hidden rows cannot crowd out the visible ones.
 */

/** The search the desktop's productivity service runs. */
export interface RemoteSearchSource {
  searchTranscripts(query: string, limit?: number): Promise<GlobalSearchResult[]>;
  searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]>;
}

/** How many rows of each kind are asked of the index before filtering: the most it answers. */
const SEARCH_CANDIDATES: Readonly<Record<RemoteSearchScope, number>> = {
  transcripts: 100,
  sessions: 50,
};

/** Rows of the sessions a phone can see, at most `limit` of them. */
export async function remoteSearch(
  host: Pick<RemoteOperationsHost, "listSessions" | "hiddenFromRemote">,
  source: RemoteSearchSource,
  query: string,
  scope: RemoteSearchScope,
  limit: number,
): Promise<GlobalSearchResult[] | SessionSearchHit[]> {
  const visible = new Set(
    (await host.listSessions())
      .filter((session) => !host.hiddenFromRemote?.(session.id))
      .map((session) => session.id),
  );
  const shown = (sessionId: string): boolean => visible.has(sessionId) && !host.hiddenFromRemote?.(sessionId);
  if (scope === "sessions")
    return (await source.searchSessions(query, SEARCH_CANDIDATES.sessions))
      .filter((hit) => shown(hit.sessionId))
      .slice(0, limit);
  return (await source.searchTranscripts(query, SEARCH_CANDIDATES.transcripts))
    .filter((row) => shown(row.sessionId))
    .slice(0, limit);
}

const QUERY_OPERATIONS = new Set<RemoteOperationName>(["workspace-files", "session-files", "session-file", "search"]);

/** Whether an operation reads its arguments from the query string (design M6). */
export function takesReadQuery(operation: RemoteOperationName): boolean {
  return QUERY_OPERATIONS.has(operation);
}

function single(searchParams: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const [key, value] of searchParams) {
    if (!allowed.includes(key)) throw new Error(`Unknown query parameter: ${key}`);
    if (values.has(key)) throw new Error(`${key} may only be specified once`);
    values.set(key, value);
  }
  return values;
}

/**
 * The arguments of a file or search read, from its query string. Unknown or repeated parameters
 * are refused; the path itself is checked where it is resolved (session-files.ts).
 */
export function readQueryParams(
  operation: RemoteOperationName,
  searchParams: URLSearchParams,
): Pick<RemoteOperationParams, "path" | "query" | "scope" | "limit"> {
  if (operation === "session-files" || operation === "session-file") {
    const path = single(searchParams, ["path"]).get("path");
    return path === undefined ? {} : { path };
  }
  if (operation === "search") {
    const values = single(searchParams, ["q", "scope", "limit"]);
    const query = (values.get("q") ?? "").trim();
    if (!query) throw new Error("A search needs words");
    if (Array.from(query).length > REMOTE_SEARCH_QUERY_LIMIT) throw new Error("The search is too long");
    const scope = values.get("scope");
    if (scope !== "transcripts" && scope !== "sessions") throw new Error("Search scope is invalid");
    const most = REMOTE_SEARCH_LIMITS[scope];
    const asked = values.has("limit") ? Number(values.get("limit")) : most;
    if (!Number.isInteger(asked) || asked < 1) throw new Error("Search limit is invalid");
    return { query, scope, limit: Math.min(asked, most) };
  }
  single(searchParams, []);
  return {};
}
