/**
 * Moves the caret to the end of the composer's input inside `root`, and reports whether there was
 * an input to take it. A surface that does not own the composer (a chip beside the turn status)
 * reaches the textarea through the DOM of the one composer on screen.
 */
export function focusComposerInput(root: ParentNode | null): boolean {
  const input = root?.querySelector<HTMLTextAreaElement>(".composer textarea:not([disabled])");
  if (!input) return false;
  input.focus();
  const end = input.value.length;
  input.setSelectionRange(end, end);
  return true;
}
