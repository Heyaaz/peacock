/**
 * What the browser pane's address bar sends for what the person typed, read the way Chrome's address
 * bar reads it: an address as it is, a bare host with its scheme added, and anything else as a
 * search. Before, "react hooks" became `https://react hooks`, which cannot be parsed, so pressing
 * Enter did nothing and said nothing (#274). Adapted from OpenBot's address bar (MIT).
 *
 * This is for typed text only. What a page navigates to on its own is a different question (an
 * address or a refusal, never a search), and the main process keeps its own guard for it.
 */

const SEARCH_URL = "https://www.google.com/search?q=";

const HAS_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:about|data|mailto|view-source|javascript|blob|tel|sms):)/iu;

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu;

const LOOKS_LIKE_HOST = /^(?:\[[0-9a-f:.]+\]|[^\s/?#:]+\.[^\s/?#:]+)(?::\d+)?(?:[/?#]\S*)?$/iu;

const NAME_WITH_PORT = /^[^\s/?#:]+:\d+(?:[/?#]\S*)?$/u;

export function isSecureAddress(address: string): boolean {
  return /^https:\/\//iu.test(address);
}

export function addressFromTyped(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (HAS_SCHEME.test(text)) return text;
  if (LOCAL_HOST.test(text)) return `http://${text}`;
  if (LOOKS_LIKE_HOST.test(text) || NAME_WITH_PORT.test(text)) return `https://${text}`;
  return `${SEARCH_URL}${encodeURIComponent(text)}`;
}
