
export function choiceForDigit(key: string, count: number): number | undefined {
  if (!/^[1-9]$/u.test(key)) return undefined;
  const index = Number(key) - 1;
  return index < count ? index : undefined;
}

export function stepChoice(index: number, count: number, key: string): number {
  if (count <= 0) return 0;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  return index;
}

export function defaultChoice(options: readonly { kind: string }[]): number {
  const once = options.findIndex((option) => option.kind === "allow_once");
  return once >= 0 ? once : 0;
}

export function approveChoice(options: readonly { kind: string }[]): number | undefined {
  const index = defaultChoice(options);
  return options[index]?.kind.startsWith("allow") ? index : undefined;
}

export function rejectChoice(options: readonly { kind: string }[]): number | undefined {
  const once = options.findIndex((option) => option.kind === "reject_once");
  if (once >= 0) return once;
  const any = options.findIndex((option) => option.kind.startsWith("reject"));
  return any >= 0 ? any : undefined;
}

export function pickedChoice(options: readonly { optionId: string; kind: string }[], picked: string | undefined): number {
  const index = picked === undefined ? -1 : options.findIndex((option) => option.optionId === picked);
  return index >= 0 ? index : defaultChoice(options);
}

export const SETTLE_MS = 350;
export const OWN_SCROLL_MS = 200;
const MOVE_EPSILON_PX = 0.5;

export interface SettleState {
  top: number | undefined;
  holdUntil: number;
}

export function appearedAt(now: number): SettleState {
  return { top: undefined, holdUntil: now + SETTLE_MS };
}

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

export function clickMayAnswer(detail: number, settled: boolean): boolean {
  return detail === 0 || settled;
}
