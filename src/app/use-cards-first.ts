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
 * The panel list (the launcher) and the file viewer are such panels too, and are closed the same way.
 *
 * The browser is not closed while it is held (#242): the agent waits on the person there, or the
 * person drives it. A card that arrives meanwhile is seen without closing it; when the hold lets go
 * with such a card still waiting, the covering browser is closed then, once. A card that was already
 * waiting before the hold does not close a browser the person opened over it on purpose.
 *
 * Adapted from OpenBot's useCardsFirst (MIT, CopilotKit/openbot,
 * app/src/components/computer/use-cards-first.ts).
 */

export function waitingCardIds(
  approvals: readonly { id: string }[],
  questions: readonly { id: string }[],
): string[] {
  return [
    ...approvals.map((approval) => `approval:${approval.id}`),
    ...questions.map((question) => `question:${question.id}`),
  ];
}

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
  sessionId: string | undefined;
  waiting: readonly string[];
  covers: boolean;
  close: () => void;
}): { cardWaiting: boolean } {
  const key = waiting.join(SEPARATOR);
  const seen = useRef(new Map<string, ReadonlySet<string>>());
  const latest = useRef({ covers, close });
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

export function useCoveringPanels({
  sessionId,
  waiting,
  closeBrowser,
  closeInspector,
  closeLauncher,
  closeFiles,
  browserHeld = false,
}: {
  sessionId: string | undefined;
  waiting: readonly string[];
  closeBrowser: () => void;
  closeInspector: () => void;
  closeLauncher?: () => void;
  closeFiles?: () => void;
  browserHeld?: boolean;
}): {
  onBrowserCovers: (covers: boolean) => void;
  onInspectorCovers: (covers: boolean) => void;
  onLauncherCovers: (covers: boolean) => void;
  onFilesCovers: (covers: boolean) => void;
  cardWaiting: boolean;
} {
  const [covering, setCovering] = useState({ browser: false, inspector: false, launcher: false, files: false });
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
  const onLauncherCovers = useCallback(
    (covers: boolean) =>
      setCovering((current) => (current.launcher === covers ? current : { ...current, launcher: covers })),
    [],
  );
  const onFilesCovers = useCallback(
    (covers: boolean) =>
      setCovering((current) => (current.files === covers ? current : { ...current, files: covers })),
    [],
  );
  const { cardWaiting } = useCardsFirst({
    sessionId,
    waiting,
    covers: covering.browser || covering.inspector || covering.launcher || covering.files,
    close: () => {
      if (covering.browser && !browserHeld) closeBrowser();
      if (covering.inspector) closeInspector();
      if (covering.launcher) closeLauncher?.();
      if (covering.files) closeFiles?.();
    },
  });
  const key = waiting.join(SEPARATOR);
  const latest = useRef({ waiting, covers: covering.browser, closeBrowser });
  useEffect(() => {
    latest.current = { waiting, covers: covering.browser, closeBrowser };
  });
  const hold = useRef<{ before: ReadonlySet<string>; arrived: Set<string> } | undefined>(undefined);
  useEffect(() => {
    if (!browserHeld) return;
    const cards = key ? key.split(SEPARATOR) : [];
    hold.current ??= { before: new Set(cards), arrived: new Set() };
    for (const card of cards) if (!hold.current.before.has(card)) hold.current.arrived.add(card);
  }, [browserHeld, key]);
  const wasHeld = useRef(browserHeld);
  useEffect(() => {
    const was = wasHeld.current;
    wasHeld.current = browserHeld;
    if (!was || browserHeld) return;
    const arrived = hold.current?.arrived;
    hold.current = undefined;
    const { waiting: now, covers, closeBrowser: close } = latest.current;
    if (arrived && covers && now.some((card) => arrived.has(card))) close();
  }, [browserHeld]);
  return { onBrowserCovers, onInspectorCovers, onLauncherCovers, onFilesCovers, cardWaiting };
}
