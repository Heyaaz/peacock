import type { AgentKindId, SessionSurface } from "../../shared/agent-contract";
import { searchTerms } from "../../shared/session-search";

/**
 * A thing ⌘K can do, not a place in a transcript: a new session, a panel, a
 * setting. The shell owns what running it means; the dialog only matches it.
 *
 * The action list follows OpenBot (MIT, CopilotKit/openbot),
 * app/src/components/navigation/command-menu.tsx. The code is written for this
 * app; see THIRD_PARTY_NOTICES.md.
 */
export interface SearchAction {
  id: string;
  title: string;
  subtitle?: string;
  /** Extra words that should find it (an agent's id, an English name). */
  keywords?: string;
  /** The right-hand label; a shortcut when there is one. */
  shortcut?: string;
  /** A new session's agent and screen, when the action opens one. */
  agentKind?: AgentKindId;
  surface?: SessionSurface;
}

/** Actions matching every word of the query, in the order the shell gave them. */
export function filterSearchActions(
  actions: readonly SearchAction[],
  query: string,
): SearchAction[] {
  if (!query.trim()) return [...actions];
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  return actions.filter((action) => {
    const haystack = `${action.title} ${action.subtitle ?? ""} ${action.keywords ?? ""}`.toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
