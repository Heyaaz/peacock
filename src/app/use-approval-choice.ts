import { createContext, useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import {
  appearedAt,
  choiceForDigit,
  hasSettled,
  observeTop,
  OWN_SCROLL_MS,
  stepChoice,
  type SettleState,
} from "./approval-choice";
import { isTextEntryTarget, modalDialogOpen } from "./shell-model";

/**
 * The waiting approval the number keys answer while focus is on no card: the one the banner
 * above the composer points at (what ⌘↵ answers too). A card that has focus inside it always
 * takes its own keys, whichever it is.
 */
export const ActiveApprovalContext = createContext<string | undefined>(undefined);
/** Set by a pane whose approval UI is the one place to answer it; the transcript cards stand down. */
export const ApprovalDecisionContext = createContext<"card" | "dock">("card");

/** The element an option's own attribute marks, so a key on any other control in the card is left alone. */
const OPTION_SELECTOR = "[data-approval-option]";

/**
 * The conversation's scroller. It holds the focus after the way back to the newest content is used
 * from the keyboard (transcript.tsx), and holds no control: as far as these keys go it is the page
 * itself, the same as <body>, and not somewhere the keys are another control's.
 */
const PAGE_REST_SELECTOR = ".transcript";

export interface ApprovalKeys {
  /** The card whose choices the keys move between. */
  card: RefObject<HTMLElement | null>;
  /** Waiting for an answer: a decided card takes no keys. */
  waiting: boolean;
  /** This card is the one the number keys reach from outside any card. */
  active: boolean;
  count: number;
  /** The picked choice now. */
  current: () => number;
  /** Picks a choice and puts focus on it, so Enter answers it. */
  pick: (index: number) => void;
}

/**
 * 1–9 pick a choice, ↑/↓ move between them, and Enter (the focused button's own key) answers.
 * Picking is never an answer, and nothing the pointer does picks: the keys here and a click
 * are the only ways in.
 *
 * Digits are the message box's while it has focus, and the field of any other text input. From
 * nowhere in particular (the page itself has focus) the waiting card the banner points at takes
 * them. ↑/↓ are taken only on a choice's own button: with focus anywhere else they keep scrolling
 * the conversation.
 */
export function useApprovalKeys(keys: ApprovalKeys): void {
  const latest = useRef(keys);
  // read by the key handler, which runs after the commit that set it
  useEffect(() => {
    latest.current = keys;
  });
  const waiting = keys.waiting;
  useEffect(() => {
    if (!waiting) return;
    function onKeyDown(event: KeyboardEvent): void {
      const { card, active, count, current, pick } = latest.current;
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return;
      const root = card.current;
      if (!root || isTextEntryTarget(event.target)) return;
      const target = event.target instanceof Element ? event.target : null;
      const inside = target !== null && root.contains(target);
      const digit = choiceForDigit(event.key, count);
      if (digit !== undefined) {
        const onPage =
          target === null ||
          target === document.body ||
          target === document.documentElement ||
          target.matches(PAGE_REST_SELECTOR);
        if (!inside && !(active && onPage && !modalDialogOpen(document))) return;
        event.preventDefault();
        pick(digit);
        return;
      }
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") && target?.closest(OPTION_SELECTOR) && inside) {
        event.preventDefault();
        pick(stepChoice(current(), count, event.key));
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [waiting]);
}

/**
 * Whether a click on the card may answer yet. The card is watched while it waits: when it
 * appears, and whenever it moves without the person scrolling (the transcript measuring the
 * rows above it, a reveal re-centring it), clicks are held back until it has held still
 * (see `SETTLE_MS`). The pointer has not moved in that time, so the answer under it is no
 * longer the one it was aimed at. The caller reads this when a click arrives.
 */
export function useSettledClick(card: RefObject<HTMLElement | null>, watching: boolean): () => boolean {
  // Not settled until the effect below has started watching the card.
  const state = useRef<SettleState>({ top: undefined, holdUntil: Number.POSITIVE_INFINITY });
  const lastOwnInput = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    const root = card.current;
    if (!watching || !root) return;
    state.current = appearedAt(performance.now());
    let frame = 0;
    const sample = (): void => {
      frame = 0;
      const now = performance.now();
      state.current = observeTop(
        state.current,
        root.getBoundingClientRect().top,
        now,
        now - lastOwnInput.current < OWN_SCROLL_MS,
      );
      // Keep looking until the hold has run out; a scroll, a resize or a change of size starts it again.
      if (!hasSettled(state.current, now)) frame = requestAnimationFrame(sample);
    };
    const wake = (): void => {
      if (frame === 0) frame = requestAnimationFrame(sample);
    };
    const ownInput = (): void => {
      lastOwnInput.current = performance.now();
    };
    wake();
    const inputs = ["wheel", "touchmove", "keydown"] as const;
    for (const type of inputs) window.addEventListener(type, ownInput, { capture: true, passive: true });
    window.addEventListener("scroll", wake, { capture: true, passive: true });
    window.addEventListener("resize", wake);
    const resizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(wake);
    resizes?.observe(root);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      for (const type of inputs) window.removeEventListener(type, ownInput, { capture: true });
      window.removeEventListener("scroll", wake, { capture: true });
      window.removeEventListener("resize", wake);
      resizes?.disconnect();
    };
  }, [card, watching]);
  return useCallback(() => hasSettled(state.current, performance.now()), []);
}
