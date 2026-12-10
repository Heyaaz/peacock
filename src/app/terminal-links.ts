/**
 * What a click on a link in a terminal does, the same for every kind of link (a plain URL, an OSC 8
 * hyperlink): Cmd or Ctrl opens it, in Peacock's browser pane when there is one, and Shift as well
 * sends it to the system browser. A click without either key is a click in the terminal.
 */
export function activateTerminalUrl(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey">,
  uri: string,
  openInPane: ((url: string) => void) | undefined,
  openExternal: (url: string) => void = (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
): void {
  if (!(event.metaKey || event.ctrlKey)) return;
  if (!/^https?:\/\//u.test(uri)) return;
  if (!event.shiftKey && openInPane) {
    openInPane(uri);
    return;
  }
  openExternal(uri);
}
