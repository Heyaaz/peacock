function composerInput(root: ParentNode | null): HTMLTextAreaElement | null {
  return root?.querySelector<HTMLTextAreaElement>(".composer textarea:not([disabled])") ?? null;
}

/**
 * Moves the caret to the end of the composer's input inside `root`, and reports whether there was
 * an input to take it. A surface that does not own the composer (a chip beside the turn status)
 * reaches the textarea through the DOM of the one composer on screen.
 *
 * Telling the running turn which way to go is not here: it changes the draft, and the draft is the
 * composer's. That is `ComposerHandle.focusForSteer` (composer.tsx).
 */
export function focusComposerInput(root: ParentNode | null): boolean {
  const input = composerInput(root);
  if (!input) return false;
  input.focus();
  const end = input.value.length;
  input.setSelectionRange(end, end);
  return true;
}

/**
 * Whether the message box may be given the focus after a pick from a menu (a model, a reasoning
 * level). Not where that raises the on-screen keyboard: a touch screen, whose pointer cannot hover,
 * and the remote client (a phone's PWA, or any browser reaching the host through its remote access
 * server), where choosing a model every time would put the keyboard up over the conversation.
 *
 * The remote client is what `selectBackend` (main.tsx) makes of a window with no desktop bridge.
 */
export function mayFocusAfterPick(): boolean {
  if (typeof window === "undefined") return false;
  if (!window.agentControlDesktop?.gjc) return false;
  return !(window.matchMedia?.("(hover: none)")?.matches ?? false);
}
