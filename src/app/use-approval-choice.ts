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

export const ActiveApprovalContext = createContext<string | undefined>(undefined);
export const ApprovalDecisionContext = createContext<"card" | "dock">("card");

const OPTION_SELECTOR = "[data-approval-option]";

const PAGE_REST_SELECTOR = ".transcript";

export interface ApprovalKeys {
  card: RefObject<HTMLElement | null>;
  waiting: boolean;
  active: boolean;
  count: number;
  current: () => number;
  pick: (index: number) => void;
}

export function useApprovalKeys(keys: ApprovalKeys): void {
  const latest = useRef(keys);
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

export function useSettledClick(card: RefObject<HTMLElement | null>, watching: boolean): () => boolean {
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
