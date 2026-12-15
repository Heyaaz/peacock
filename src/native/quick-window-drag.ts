export function installQuickWindowDrag(
  target: Pick<Document, "addEventListener" | "removeEventListener">,
  startDragging: () => Promise<void>,
  onError: (error: unknown) => void = (error) => console.error("Quick input drag failed", error),
): () => void {
  const handler = (event: MouseEvent): void => {
    if (event.button !== 0 || event.defaultPrevented) return;
    const element = event.target;
    if (!(element instanceof Element) || !element.classList.contains("quick-input")) return;
    startDragging().catch(onError);
  };
  target.addEventListener("mousedown", handler);
  return () => target.removeEventListener("mousedown", handler);
}
