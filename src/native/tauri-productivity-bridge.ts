import {
  eventSessionId,
  runsInTerminal,
  type AgentEvent,
  type AgentSession,
  type TranscriptItem,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import { isDelegationWake, isDelegationWakeText } from "../../shared/delegation";
import type {
  GlobalSearchResult,
  LinkPreview,
  ProductivityDesktopBridge,
} from "../../shared/productivity-ipc";
import {
  matchSessionDigest,
  orderSessionHits,
  searchTerms,
  sessionDigest,
  sessionSearchTerms,
  type SessionDigest,
  type SessionSearchHit,
} from "../../shared/session-search";
import {
  nativeLinkPreview,
  nativeSessionText,
  type NativeLinkPreview,
  type NativeSessionText,
} from "./native-bridge";

export interface ProductivitySource {
  listSessions(): Promise<AgentSession[]>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  getTranscriptRevision?(sessionId: string): Promise<string | undefined>;
  sessionSource?(sessionId: string): { loaded: TranscriptItem[]; sessionFile?: string } | undefined;
  onEvent?(listener: (event: AgentEvent) => void): () => void;
}

export interface TauriProductivityOptions {
  readSessionText?: (path: string) => Promise<NativeSessionText>;
  previewLink?: (url: string) => Promise<NativeLinkPreview>;
  cacheMs?: number;
}

interface IndexedItem {
  itemId: string;
  sessionId: string;
  sessionTitle: string;
  workspace: string;
  kind: string;
  displayText: string;
  searchText: string;
}

interface IndexedSession {
  session: AgentSession;
  digest: SessionDigest;
}

interface SearchIndex {
  builtAt: number;
  items: IndexedItem[];
  sessions: IndexedSession[];
}

const DEFAULT_CACHE_MS = 2_000;
const LINK_URL_LIMIT = 2048;
const LINK_CACHE_LIMIT = 128;

const SEARCH_CONTENT_EVENTS: Partial<Record<AgentEvent["type"], true>> = {
  "session.created": true,
  "session.updated": true,
  "session.deleted": true,
  "transcript.appended": true,
  "transcript.removed": true,
  "transcript.synced": true,
  "transcript.invalidated": true,
  "message.delta": true,
  "message.updated": true,
  "thought.delta": true,
  "plan.updated": true,
  "tool.updated": true,
};

export function searchable(session: AgentSession): boolean {
  if (!runsInTerminal(session)) return true;
  const kind = session.agentKind ?? "shell";
  return kind !== "shell" && agentCatalogEntry(kind).transcript;
}

export function applySearchInvalidation(
  event: AgentEvent,
  invalidate: (sessionId?: string) => void,
): void {
  if (!SEARCH_CONTENT_EVENTS[event.type]) return;
  const sessionId = eventSessionId(event);
  if (sessionId) invalidate(sessionId);
  else invalidate();
}

function displayText(item: TranscriptItem): string {
  const value = item as unknown as Record<string, unknown>;
  return [
    value.kind,
    value.content,
    value.description,
    value.output,
    value.name,
    value.command,
    value.text,
    value.question,
    value.answerSummary,
  ]
    .filter((entry): entry is string => typeof entry === "string")
    .join(" ")
    .slice(0, 100_000);
}

function searchSnippet(text: string, terms: string[]): string {
  const lower = text.toLocaleLowerCase();
  const offsets = terms.map((term) => lower.indexOf(term)).filter((offset) => offset >= 0);
  const offset = offsets.length > 0 ? Math.min(...offsets) : 0;
  const start = Math.max(0, offset - 70);
  const end = Math.min(text.length, offset + 170);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/gu, " ").trim()}${end < text.length ? "…" : ""}`;
}

function rawMessages(session: AgentSession, text: NativeSessionText): TranscriptItem[] {
  return text.items.flatMap((item) => {
    if (item.role !== "user" && item.role !== "assistant") return [];
    if (!item.text.trim() || (item.role === "user" && isDelegationWakeText(item.text))) return [];
    return [
      {
        id: item.itemId,
        kind: "message" as const,
        sessionId: session.id,
        role: item.role,
        content: item.text,
        createdAt: "",
      },
    ];
  });
}

function digestFromText(session: AgentSession, text: NativeSessionText): SessionDigest {
  const digest: SessionDigest = {
    sessionId: session.id,
    title: session.title,
    workspace: session.workspace,
  };
  for (const item of text.items) {
    if ((item.role !== "user" && item.role !== "assistant") || !item.text.trim()) continue;
    if (item.role === "user" && isDelegationWakeText(item.text)) continue;
    const message = { itemId: item.itemId, text: item.text.slice(0, 4000) };
    if (item.role === "user" && !digest.firstMessage) digest.firstMessage = message;
    digest.lastMessage = message;
  }
  return digest;
}

export function createTauriProductivityBridge(
  source: ProductivitySource,
  options: TauriProductivityOptions = {},
): ProductivityDesktopBridge {
  const readSessionText = options.readSessionText ?? nativeSessionText;
  const preview = options.previewLink ?? nativeLinkPreview;
  const cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
  let index: SearchIndex | undefined;
  let stale = true;
  let generation = 0;
  let rebuilding: Promise<void> | undefined;
  const sessionIndexes = new Map<
    string,
    { digest: SessionDigest; items: IndexedItem[]; signature: string }
  >();
  const linkCache = new Map<string, LinkPreview>();

  function invalidateSearch(sessionId?: string): void {
    stale = true;
    generation += 1;
    if (sessionId) sessionIndexes.delete(sessionId);
    else sessionIndexes.clear();
  }

  source.onEvent?.((event) => applySearchInvalidation(event, invalidateSearch));

  function rememberLink(key: string, result: LinkPreview): void {
    linkCache.delete(key);
    linkCache.set(key, result);
    while (linkCache.size > LINK_CACHE_LIMIT) {
      const oldest = linkCache.keys().next();
      if (oldest.done) break;
      linkCache.delete(oldest.value);
    }
  }

  async function indexSession(
    session: AgentSession,
  ): Promise<{ digest: SessionDigest; items: IndexedItem[]; signature: string }> {
    const sourceInfo = source.sessionSource?.(session.id);
    const loaded = sourceInfo?.loaded ?? (await source.getTranscript(session.id).catch(() => []));
    const revision = await source.getTranscriptRevision?.(session.id).catch(() => undefined);
    const last = loaded.at(-1);
    const signature = [
      session.title,
      session.workspace,
      session.updatedAtMs ?? "",
      sourceInfo?.sessionFile ?? "",
      revision ?? "",
      loaded.length,
      last ? `${last.id}:${displayText(last).length}` : "",
    ].join("\u0000");
    const known = sessionIndexes.get(session.id);
    if (known && known.signature === signature) return known;
    let transcript = loaded;
    let digest: SessionDigest;
    if (loaded.length === 0 && sourceInfo?.sessionFile) {
      try {
        const stored = await readSessionText(sourceInfo.sessionFile);
        digest = digestFromText(session, stored);
        transcript = rawMessages(session, stored);
      } catch {
        digest = sessionDigest(session, []);
      }
    } else {
      digest = sessionDigest(session, transcript);
    }
    const items: IndexedItem[] = [];
    for (let position = transcript.length - 1; position >= 0; position -= 1) {
      const item = transcript[position]!;
      if (isDelegationWake(item)) continue;
      const value = item as unknown as Record<string, unknown>;
      const text =
        item.kind === "message" && typeof value.content === "string"
          ? value.content
          : displayText(item);
      if (!text.trim()) continue;
      const kind = typeof value.kind === "string" ? value.kind : "message";
      const itemId = typeof item.id === "string" && item.id ? item.id : `index-${position}`;
      items.push({
        itemId,
        sessionId: session.id,
        sessionTitle: session.title,
        workspace: session.workspace,
        kind,
        displayText: text,
        searchText: `${session.title} ${session.workspace} ${kind} ${text}`.toLocaleLowerCase(),
      });
    }
    return { digest, items, signature };
  }

  async function buildIndex(buildGeneration: number): Promise<SearchIndex> {
    const sessions = (await source.listSessions())
      .filter(searchable)
      .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0));
    const items: IndexedItem[] = [];
    const indexed: IndexedSession[] = [];
    const seen = new Set<string>();
    const pending = new Map<string, { digest: SessionDigest; items: IndexedItem[]; signature: string }>();
    for (const session of sessions) {
      const entry = await indexSession(session);
      pending.set(session.id, entry);
      seen.add(session.id);
      indexed.push({ session, digest: entry.digest });
      items.push(...entry.items);
    }
    if (generation === buildGeneration) {
      for (const [id, entry] of pending) sessionIndexes.set(id, entry);
      for (const id of [...sessionIndexes.keys()]) if (!seen.has(id)) sessionIndexes.delete(id);
    }
    return { builtAt: Date.now(), items, sessions: indexed };
  }

  async function ensureIndex(): Promise<SearchIndex> {
    if (index && !stale && Date.now() - index.builtAt < cacheMs) return index;
    if (!rebuilding) {
      const buildGeneration = generation;
      const task = (async () => {
        try {
          const built = await buildIndex(buildGeneration);
          if (generation === buildGeneration) {
            index = built;
            stale = false;
          }
        } catch (error) {
          stale = true;
          throw error;
        }
      })().finally(() => {
        if (rebuilding === task) rebuilding = undefined;
      });
      rebuilding = task;
    }
    await rebuilding;
    if (index && !stale) return index;
    return ensureIndex();
  }

  function rebuildSearch(): Promise<void> {
    invalidateSearch();
    return ensureIndex().then(() => undefined);
  }

  return {
    async previewLink(url: string): Promise<LinkPreview> {
      if (typeof url !== "string" || url.length === 0 || url.length > LINK_URL_LIMIT)
        throw new Error("Invalid URL");
      const key = url.trim();
      const cached = linkCache.get(key);
      if (cached) return cached;
      const result = await preview(url);
      rememberLink(key, result);
      if (result.url !== key) rememberLink(result.url, result);
      return result;
    },
    async searchTranscripts(query: string, limit = 50): Promise<GlobalSearchResult[]> {
      const terms = searchTerms(query);
      if (terms.length === 0) return [];
      const current = await ensureIndex();
      const bounded = Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 50));
      const results: GlobalSearchResult[] = [];
      for (const item of current.items) {
        if (!terms.every((term) => item.searchText.includes(term))) continue;
        results.push({
          sessionId: item.sessionId,
          itemId: item.itemId,
          sessionTitle: item.sessionTitle,
          workspace: item.workspace,
          kind: item.kind,
          displayText: item.displayText,
          snippet: searchSnippet(item.displayText, terms),
        });
        if (results.length >= bounded) break;
      }
      return results;
    },
    async searchSessions(query: string, limit = 20): Promise<SessionSearchHit[]> {
      const terms = sessionSearchTerms(query);
      if (terms.length === 0) return [];
      const current = await ensureIndex();
      const bounded = Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 20));
      const hits: SessionSearchHit[] = [];
      for (const entry of current.sessions) {
        const matched = matchSessionDigest(entry.digest, terms);
        if (matched.length > 0) hits.push(...matched);
      }
      return orderSessionHits(hits).slice(0, bounded);
    },
    rebuildSearch,
  };
}
