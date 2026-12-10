import { liveTurnSubmissionMode, withSteerPrefix } from "../composer-utils";
import type { LiveTurnSubmissionMode } from "../composer-utils";

function composerInput(root: ParentNode | null): HTMLTextAreaElement | null {
  return root?.querySelector<HTMLTextAreaElement>(".composer textarea:not([disabled])") ?? null;
}

/**
 * Moves the caret to the end of the composer's input inside `root`, and reports whether there was
 * an input to take it. A surface that does not own the composer (a chip beside the turn status)
 * reaches the textarea through the DOM of the one composer on screen.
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
 * Writes the draft the way typing does. The composer's textarea is controlled, and React tracks its
 * value: the prototype's setter goes around that tracking, so the `input` event reads as an edit and
 * the composer's own onChange takes the new text.
 */
function writeDraft(input: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Focuses the composer to tell the running turn which way to go. Text sent while a turn runs is held
 * until it ends unless the draft says `/steer`, so when a plain submission would be held (queue
 * mode, or something already held ahead of it) the draft gets `/steer ` in front, once, and the
 * caret goes to its end. Where a plain submission steers already, the composer is only focused.
 */
export function focusComposerForSteer(
  root: ParentNode | null,
  held: { runningSubmission: LiveTurnSubmissionMode; hasPending: boolean },
): boolean {
  const input = composerInput(root);
  if (!input) return false;
  if (liveTurnSubmissionMode(input.value, held.runningSubmission, held.hasPending) !== "steer")
    writeDraft(input, withSteerPrefix(input.value));
  return focusComposerInput(root);
}
