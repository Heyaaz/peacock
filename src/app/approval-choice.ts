/**
 * How an approval card is answered without the pointer: the choices are numbered, the
 * arrow keys move between them, and a click that arrives right after the card moved
 * is not taken for an answer. Plain functions; `use-approval-choice.ts` wires them to
 * the window.
 */

/** The choice a number key names, when the card has one by that number. */
export function choiceForDigit(key: string, count: number): number | undefined {
  if (!/^[1-9]$/u.test(key)) return undefined;
  const index = Number(key) - 1;
  return index < count ? index : undefined;
}

/** Where ArrowUp and ArrowDown go from `index`, wrapping at either end. */
export function stepChoice(index: number, count: number, key: string): number {
  if (count <= 0) return 0;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  return index;
}

/**
 * The choice a card starts on: the narrowest allow it offers, "이번만 허용", so the first key or
 * Enter never grants more than this one call. A card with no such choice starts on its first.
 * The numbers stay in the order the runtime listed the choices; only the start moves.
 */
export function defaultChoice(options: readonly { kind: string }[]): number {
  const once = options.findIndex((option) => option.kind === "allow_once");
  return once >= 0 ? once : 0;
}

/**
 * The choice ⌘↵ answers: the one the card starts on, when that is an allow. So the shortcut grants
 * exactly what the card's own Enter would ("이번만 허용"), never the first allow the runtime happened to
 * list, which can be a folder or a session grant. A card that starts on a refusal has nothing for ⌘↵.
 */
export function approveChoice(options: readonly { kind: string }[]): number | undefined {
  const index = defaultChoice(options);
  return options[index]?.kind.startsWith("allow") ? index : undefined;
}

/** The choice ⌘⌫ answers: "거절" for this call, before a standing refusal ("항상 거절"). */
export function rejectChoice(options: readonly { kind: string }[]): number | undefined {
  const once = options.findIndex((option) => option.kind === "reject_once");
  if (once >= 0) return once;
  const any = options.findIndex((option) => option.kind.startsWith("reject"));
  return any >= 0 ? any : undefined;
}

/**
 * The choice that is picked: the one the person picked while it is still offered, the default
 * otherwise. Nothing here reads the pointer, so passing over a choice never moves it.
 */
export function pickedChoice(options: readonly { optionId: string; kind: string }[], picked: string | undefined): number {
  const index = picked === undefined ? -1 : options.findIndex((option) => option.optionId === picked);
  return index >= 0 ? index : defaultChoice(options);
}

/**
 * How long a card must have held still before a click on it answers. A card that was just
 * scrolled to, or has just grown a line, moves under a pointer that has not: the click then
 * lands on the answer that slid into place, not the one aimed at. Browsers hold a permission
 * prompt's buttons for the same reason.
 */
export const SETTLE_MS = 350;
/** A move this soon after a wheel, touch or key is the person's own scrolling, which they can see. */
export const OWN_SCROLL_MS = 200;
/** Smaller than a device pixel: subpixel rounding is not a move. */
const MOVE_EPSILON_PX = 0.5;

export interface SettleState {
  /** The card's top edge in the window, as last seen. */
  top: number | undefined;
  /** Clicks are held back until then (performance.now). */
  holdUntil: number;
}

/** A card that has just appeared holds still for the whole interval before it can be answered. */
export function appearedAt(now: number): SettleState {
  return { top: undefined, holdUntil: now + SETTLE_MS };
}

/**
 * One reading of the card's position. A move nobody asked for (content above it measured,
 * a reveal re-centring it) restarts the hold; one the person made by scrolling does not.
 */
export function observeTop(state: SettleState, top: number, now: number, ownScroll: boolean): SettleState {
  const moved = state.top !== undefined && Math.abs(top - state.top) > MOVE_EPSILON_PX;
  return {
    top,
    holdUntil: moved && !ownScroll ? Math.max(state.holdUntil, now + SETTLE_MS) : state.holdUntil,
  };
}

export function hasSettled(state: SettleState, now: number): boolean {
  return now >= state.holdUntil;
}

/**
 * Whether a click on a choice may answer. Only a click the pointer made is held back: a key
 * press that activates the focused button (`detail` 0) is aimed at what has focus, and the
 * person sees the focus ring move.
 */
export function clickMayAnswer(detail: number, settled: boolean): boolean {
  return detail === 0 || settled;
}
