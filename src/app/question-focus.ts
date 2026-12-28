import { isTextEntryTarget, textEntryHasText } from "./shell-model";

export const TYPING_IDLE_MS = 1500;

let lastTypedAt = Number.NEGATIVE_INFINITY;

if (typeof window !== "undefined")
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" && isTextEntryTarget(event.target)) lastTypedAt = performance.now();
    },
    { capture: true, passive: true },
  );

function startsText(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.isComposing || event.keyCode === 229) return true;
  return [...event.key].length === 1 && !/^[\s\d]$/u.test(event.key);
}

export function takeQuestionFocus(target: HTMLElement | null | undefined): (() => void) | undefined {
  if (!target) return undefined;
  const previous = document.activeElement;
  const field = previous instanceof HTMLElement && isTextEntryTarget(previous) ? previous : undefined;
  if (field && (textEntryHasText(field) || performance.now() - lastTypedAt < TYPING_IDLE_MS)) return undefined;
  target.focus();
  if (!field || field === target || isTextEntryTarget(target)) return undefined;
  const giveBack = (event: KeyboardEvent): void => {
    if (startsText(event) && field.isConnected) field.focus();
  };
  target.addEventListener("keydown", giveBack);
  return () => target.removeEventListener("keydown", giveBack);
}
