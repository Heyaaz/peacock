import { useCallback, useEffect, useRef, useState } from "react";

/**
 * THE CARDS THAT WAIT ON THE PERSON COME BEFORE A PANEL THAT COVERS THE CONVERSATION.
 *
 * Where the browser or the inspector has no room beside the conversation it is laid over it
 * (ResizableSidePanel). A person watching a page there could miss the agent stopping to ask
 * them something: the card sat in the conversation, under the panel. So:
 *
 * - a card that starts waiting closes the covering panel, once, so the person sees what is asked
 *   of them; opened again by the person, the panel stays until another card starts waiting;
 * - while a card waits, `cardWaiting` says so, for anything that would open a panel by itself.
 *   Nothing opens one by itself yet: the panels open from a button, a link or a tool row.
 *
 * Beside the conversation the cards are already in view, and nothing here does anything.
 *
 * The browser is not closed while it is held (#242): the agent waits on the person there, or the
 * person drives it. A card that arrives meanwhile is seen without closing it; when the hold lets go
 * with a card still waiting, the covering browser is closed then, once.
 *
 * Adapted from OpenBot's useCardsFirst (MIT, CopilotKit/openbot,
 * app/src/components/computer/use-cards-first.ts).
 */

/** What waits on the person in a session: approvals for a tool, and questions to answer. */
export function waitingCardIds(
  approvals: readonly { id: string }[],
  questions: readonly { id: string }[],
): string[] {
  return [
    ...approvals.map((approval) => `approval:${approval.id}`),
    ...questions.map((question) => `question:${question.id}`),
  ];
}

/**
 * Whether any card waiting now was not waiting when the session was last looked at. A session
 * not looked at yet has nothing seen, so everything waiting in it arrives together.
 */
export function hasArrivedCard(
  seen: ReadonlySet<string> | undefined,
  waiting: ReadonlySet<string>,
): boolean {
  for (const card of waiting) if (!seen?.has(card)) return true;
  return false;
}

const SEPARATOR = "\n";

export function useCardsFirst({
  sessionId,
  waiting,
  covers,
  close,
}: {
  /** The session whose cards these are. */
  sessionId: string | undefined;
  /** What waits in it, from `waitingCardIds`. */
  waiting: readonly string[];
  /** A panel is laid over the conversation right now. */
  covers: boolean;
  /** Close the panels that cover. */
  close: () => void;
}): { cardWaiting: boolean } {
  const key = waiting.join(SEPARATOR);
  // per session, so a card still waiting when the person comes back to a session is not new
  const seen = useRef(new Map<string, ReadonlySet<string>>());
  const latest = useRef({ covers, close });
  // declared before the effect that reads it, so it runs first
  useEffect(() => {
    latest.current = { covers, close };
  });
  useEffect(() => {
    if (!sessionId) return;
    const now = new Set(key ? key.split(SEPARATOR) : []);
    const arrived = hasArrivedCard(seen.current.get(sessionId), now);
    seen.current.set(sessionId, now);
    if (arrived && latest.current.covers) latest.current.close();
  }, [sessionId, key]);
  return { cardWaiting: waiting.length > 0 };
}

/**
 * Which side panels are over the conversation, and the closing of them when a card arrives:
 * the shell hands each panel its `on...Covers` and its own way to close.
 */
export function useCoveringPanels({
  sessionId,
  waiting,
  closeBrowser,
  closeInspector,
  browserHeld = false,
}: {
  sessionId: string | undefined;
  waiting: readonly string[];
  closeBrowser: () => void;
  closeInspector: () => void;
  /** The browser may not be closed for a card now: the agent waits on the person in it, or they drive it. */
  browserHeld?: boolean;
}): {
  onBrowserCovers: (covers: boolean) => void;
  onInspectorCovers: (covers: boolean) => void;
  cardWaiting: boolean;
} {
  const [covering, setCovering] = useState({ browser: false, inspector: false });
  const onBrowserCovers = useCallback(
    (covers: boolean) =>
      setCovering((current) => (current.browser === covers ? current : { ...current, browser: covers })),
    [],
  );
  const onInspectorCovers = useCallback(
    (covers: boolean) =>
      setCovering((current) => (current.inspector === covers ? current : { ...current, inspector: covers })),
    [],
  );
  const { cardWaiting } = useCardsFirst({
    sessionId,
    waiting,
    covers: covering.browser || covering.inspector,
    close: () => {
      if (covering.browser && !browserHeld) closeBrowser();
      if (covering.inspector) closeInspector();
    },
  });
  // the close a hold put off: a card still waiting when it lets go closes the covering browser, once
  const latest = useRef({ waiting: waiting.length > 0, covers: covering.browser, closeBrowser });
  // declared before the effect that reads it, so it runs first
  useEffect(() => {
    latest.current = { waiting: waiting.length > 0, covers: covering.browser, closeBrowser };
  });
  const wasHeld = useRef(browserHeld);
  useEffect(() => {
    const was = wasHeld.current;
    wasHeld.current = browserHeld;
    if (was && !browserHeld && latest.current.waiting && latest.current.covers) latest.current.closeBrowser();
  }, [browserHeld]);
  return { onBrowserCovers, onInspectorCovers, cardWaiting };
}
