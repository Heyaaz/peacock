function externalUrl(raw: unknown, base: string): string | undefined {
  if (typeof raw !== "string" && !(raw instanceof URL)) return undefined;
  try {
    const url = new URL(String(raw), base);
    if (url.protocol !== "https:") return undefined;
    if (url.origin === new URL(base).origin) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function installExternalLinks(target: Window, open: (url: string) => Promise<void>): () => void {
  const originalOpen = target.open;
  const launch = (url: string): void => {
    void open(url).catch(() => undefined);
  };
  target.open = function (this: Window, url?: string | URL, ...rest: unknown[]) {
    const external = externalUrl(url, target.location.href);
    if (external) {
      launch(external);
      return null;
    }
    return (originalOpen as (...args: unknown[]) => Window | null).call(this, url, ...rest);
  } as Window["open"];
  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0) return;
    const element = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(element instanceof HTMLAnchorElement)) return;
    const external = externalUrl(element.getAttribute("href"), target.location.href);
    if (!external) return;
    event.preventDefault();
    launch(external);
  };
  target.document.addEventListener("click", onClick);
  return () => {
    target.open = originalOpen;
    target.document.removeEventListener("click", onClick);
  };
}
