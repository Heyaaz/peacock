import type { TranscriptItem } from "./agent-contract.js";
import { isDelegationWake } from "./delegation.js";

/**
 * Finding a session by its own words: its title, the first thing the user said in it, and
 * the last message. Themis's session rows carry no message text, so the main process keeps
 * a digest per session next to the transcript search index (productivity-service.ts) and
 * answers from that; nothing here reads a transcript.
 *
 * Idea from OpenBot (MIT, CopilotKit/openbot): docs/using-openbot.md "Find a Bot or a
 * conversation". The words that match are the conversation's own, so a session is not found
 * because its folder name matches.
 */

export const MIN_SESSION_SEARCH_CHARS = 2;

export const SESSION_DIGEST_TEXT_LIMIT = 4000;

export type SessionSearchField = "title" | "firstMessage" | "lastMessage";

export const SESSION_SEARCH_FIELDS: readonly SessionSearchField[] = ["title", "firstMessage", "lastMessage"];

export interface DigestMessage {
  itemId: string;
  text: string;
}

export interface SessionDigest {
  sessionId: string;
  title: string;
  workspace: string;
  firstMessage?: DigestMessage;
  lastMessage?: DigestMessage;
}

export interface MatchPreview {
  before: string;
  match: string;
  after: string;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  workspace: string;
  field: SessionSearchField;
  itemId?: string;
  preview: MatchPreview;
}

export function searchTerms(query: string): string[] {
  return (String(query).toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) || []).slice(0, 12);
}

export function sessionSearchTerms(query: string): string[] {
  const terms = searchTerms(query);
  return terms.some((term) => Array.from(term).length >= MIN_SESSION_SEARCH_CHARS) ? terms : [];
}

function clip(text: string): string {
  return text.length > SESSION_DIGEST_TEXT_LIMIT ? text.slice(0, SESSION_DIGEST_TEXT_LIMIT) : text;
}

export function sessionDigest(
  session: { id: string; title: string; workspace: string },
  items: readonly TranscriptItem[],
): SessionDigest {
  const digest: SessionDigest = { sessionId: session.id, title: session.title, workspace: session.workspace };
  for (const item of items) {
    if (item.kind !== "message" || typeof item.content !== "string" || item.content.trim() === "" || isDelegationWake(item)) continue;
    const message = { itemId: item.id, text: clip(item.content) };
    if (item.role === "user" && !digest.firstMessage) digest.firstMessage = message;
    digest.lastMessage = message;
  }
  return digest;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

const PREVIEW_BEFORE = 24;
const PREVIEW_AFTER = 72;

export function matchPreview(text: string, terms: readonly string[]): MatchPreview | undefined {
  if (terms.length === 0) return undefined;
  const flat = text.replace(/\s+/gu, " ").trim();
  let first: { index: number; length: number } | undefined;
  for (const term of terms) {
    const found = new RegExp(escapeRegExp(term), "iu").exec(flat);
    if (!found) return undefined;
    if (!first || found.index < first.index) first = { index: found.index, length: found[0].length };
  }
  if (!first) return undefined;
  const matchEnd = first.index + first.length;
  let start = Math.max(0, first.index - PREVIEW_BEFORE);
  let end = Math.min(flat.length, matchEnd + PREVIEW_AFTER);
  if (start > 0 && isLowSurrogate(flat.charCodeAt(start))) start += 1;
  if (end < flat.length && isHighSurrogate(flat.charCodeAt(end - 1))) end -= 1;
  return {
    before: `${start > 0 ? "…" : ""}${flat.slice(start, first.index)}`,
    match: flat.slice(first.index, matchEnd),
    after: `${flat.slice(matchEnd, end)}${end < flat.length ? "…" : ""}`,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function matchSessionDigest(digest: SessionDigest, terms: readonly string[]): SessionSearchHit[] {
  const hit = (
    field: SessionSearchField,
    text: string,
    itemId?: string,
  ): SessionSearchHit[] => {
    const preview = matchPreview(text, terms);
    if (!preview) return [];
    return [
      {
        sessionId: digest.sessionId,
        sessionTitle: digest.title,
        workspace: digest.workspace,
        field,
        ...(itemId === undefined ? {} : { itemId }),
        preview,
      },
    ];
  };
  const { firstMessage, lastMessage } = digest;
  return [
    ...hit("title", digest.title),
    ...(firstMessage ? hit("firstMessage", firstMessage.text, firstMessage.itemId) : []),
    ...(lastMessage && lastMessage.itemId !== firstMessage?.itemId
      ? hit("lastMessage", lastMessage.text, lastMessage.itemId)
      : []),
  ];
}

export function orderSessionHits(hits: readonly SessionSearchHit[]): SessionSearchHit[] {
  return SESSION_SEARCH_FIELDS.flatMap((field) => hits.filter((hit) => hit.field === field));
}

export function withoutSessionHits<T extends { sessionId: string; itemId: string }>(
  rows: readonly T[],
  hits: readonly SessionSearchHit[],
): T[] {
  const shown = new Set(hits.flatMap((hit) => (hit.itemId === undefined ? [] : [`${hit.sessionId}\u0000${hit.itemId}`])));
  return rows.filter((row) => !shown.has(`${row.sessionId}\u0000${row.itemId}`));
}
