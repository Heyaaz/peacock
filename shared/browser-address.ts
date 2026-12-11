/**
 * What the browser pane's address bar sends for what the person typed, read the way Chrome's address
 * bar reads it: an address as it is, a bare host with its scheme added, and anything else as a
 * search. Before, "react hooks" became `https://react hooks`, which cannot be parsed, so pressing
 * Enter did nothing and said nothing (#274). Adapted from OpenBot's address bar (MIT).
 *
 * This is for typed text only. What a page navigates to on its own is a different question (an
 * address or a refusal, never a search), and the main process keeps its own guard for it.
 */

/** Where words that are not an address are looked up. The pane is Chromium, so Chrome's own default. */
const SEARCH_URL = "https://www.google.com/search?q=";

/**
 * Text that already says how to reach it. `localhost:3000` is not one: its `localhost:` is a host,
 * not a scheme, so only a scheme followed by `//`, or one of the few that never take it, counts.
 * The ones listed are refused by the pane's http/https check, and are listed so that a pasted
 * `javascript:...` is refused instead of being sent to a search engine as a query.
 */
const HAS_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:about|data|mailto|view-source|javascript|blob|tel|sms):)/iu;

/**
 * A machine on this computer. A dev server there rarely speaks https, so it gets http where
 * every other bare host gets https.
 */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu;

/** A host with no spaces (a name with a dot in it, or a bracketed IPv6 address), perhaps with a port and a path. */
const LOOKS_LIKE_HOST = /^(?:\[[0-9a-f:.]+\]|[^\s/?#:]+\.[^\s/?#:]+)(?::\d+)?(?:[/?#]\S*)?$/iu;

/**
 * A one-word machine name with a port: `devbox:3000`, a Tailscale short name. It has no dot, so the
 * pattern above cannot know it is a host, but the port says so; without it the name went to a
 * search engine, which both missed the machine and told the engine its name. A bare word without
 * a port is still a search.
 */
const NAME_WITH_PORT = /^[^\s/?#:]+:\d+(?:[/?#]\S*)?$/u;

/** Whether the page at `address` came over https, which the address bar says with a lock. */
export function isSecureAddress(address: string): boolean {
  return /^https:\/\//iu.test(address);
}

/** The address to go to for what was `typed`; null when nothing was typed. */
export function addressFromTyped(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  if (HAS_SCHEME.test(text)) return text;
  if (LOCAL_HOST.test(text)) return `http://${text}`;
  if (LOOKS_LIKE_HOST.test(text) || NAME_WITH_PORT.test(text)) return `https://${text}`;
  return `${SEARCH_URL}${encodeURIComponent(text)}`;
}
