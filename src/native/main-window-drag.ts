const DRAG_REGION = ".window-drag-region, .sidebar-reveal, .chat-header, .connection-banner";
const NO_DRAG =
  "button, input, textarea, select, label, a, [role='button'], [contenteditable='true'], .sidebar-collapse, .sidebar-grip, .sidebar-actions--compact, .connection-banner__retry";

export interface DraggableWindow {
  startDragging(): Promise<void>;
  toggleMaximize(): Promise<void>;
}

export function installMainWindowDrag(
  target: Pick<Document, "addEventListener" | "removeEventListener">,
  window: DraggableWindow,
  onError: (error: unknown) => void = (error) => console.error("Window drag failed", error),
): () => void {
  const handler = (event: MouseEvent): void => {
    if (event.button !== 0 || event.defaultPrevented) return;
    const element = event.target;
    if (!(element instanceof Element) || element.closest(NO_DRAG) || !element.closest(DRAG_REGION)) return;
    const action = event.detail === 2 ? window.toggleMaximize() : window.startDragging();
    action.catch(onError);
  };
  target.addEventListener("mousedown", handler);
  return () => target.removeEventListener("mousedown", handler);
}
