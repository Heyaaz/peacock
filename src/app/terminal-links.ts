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
