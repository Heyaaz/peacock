function composerInput(root: ParentNode | null): HTMLTextAreaElement | null {
  return root?.querySelector<HTMLTextAreaElement>(".composer textarea:not([disabled])") ?? null;
}

export function focusComposerInput(root: ParentNode | null): boolean {
  const input = composerInput(root);
  if (!input) return false;
  input.focus();
  const end = input.value.length;
  input.setSelectionRange(end, end);
  return true;
}

export function mayFocusAfterPick(): boolean {
  if (typeof window === "undefined") return false;
  if (!window.agentControlDesktop?.gjc) return false;
  return !(window.matchMedia?.("(hover: none)")?.matches ?? false);
}
