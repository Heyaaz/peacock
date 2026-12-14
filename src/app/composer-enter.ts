import { IME_FOLLOWUP_WINDOW_MS } from "../composer-utils";

export function selectedCommandDraft(name: string): string {
  return `/${name} `;
}

export interface ComposerEnterEvent {
  key: string;
  shiftKey: boolean;
  composing: boolean;
  compositionEndedAt: number;
  now: number;
  draftEmpty: boolean;
  paletteOpen: boolean;
}

export interface ComposerEnterEffects {
  preventDefault: () => void;
  submit: () => void;
  arm: (at: number) => void;
  disarm: () => void;
  defer: () => void;
}

export function handleComposerEnter(
  event: ComposerEnterEvent,
  effects: ComposerEnterEffects,
): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey) {
    effects.disarm();
    return false;
  }
  if (event.composing) {
    effects.preventDefault();
    if (event.draftEmpty) {
      effects.disarm();
      effects.submit();
      return true;
    }
    effects.arm(event.now);
    return true;
  }
  if (event.now - event.compositionEndedAt < IME_FOLLOWUP_WINDOW_MS) {
    effects.preventDefault();
    if (!event.draftEmpty) effects.defer();
    return true;
  }
  if (event.paletteOpen) return false;
  effects.preventDefault();
  effects.submit();
  return true;
}

