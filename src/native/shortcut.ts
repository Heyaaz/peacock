import { sessionShortcutForInput, type SessionShortcut } from "../../shared/settings-ipc";

export function nativeSessionShortcut(event: {
  type: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
}): SessionShortcut | undefined {
  if (event.repeat || event.defaultPrevented || event.isComposing) return undefined;
  return sessionShortcutForInput({
    type: "keyDown",
    key: event.key,
    meta: event.metaKey,
    control: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
  });
}
