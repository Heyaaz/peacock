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

function replacesApp(raw: string | null, base: string): boolean {
  if (raw === null || raw.startsWith("#")) return false;
  try {
    const url = new URL(raw, base);
    const app = new URL(base);
    return url.protocol === app.protocol && url.host === app.host;
  } catch {
    return false;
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
    const href = element.getAttribute("href");
    const external = externalUrl(href, target.location.href);
    if (!external) {
      if (!element.hasAttribute("download") && replacesApp(href, target.location.href)) event.preventDefault();
      return;
    }
    event.preventDefault();
    launch(external);
  };
  target.document.addEventListener("click", onClick);
  return () => {
    target.open = originalOpen;
    target.document.removeEventListener("click", onClick);
  };
}
