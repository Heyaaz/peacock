import { createContext, useContext } from "react";
import type { ComponentPropsWithoutRef, MouseEvent } from "react";
import { defaultUrlTransform } from "react-markdown";
import { fromFolder, resolveTerminalFilePath } from "../doriterm/terminal/file-links";

export const OpenFileLinkContext = createContext<((path: string) => void) | null>(null);

const FILE_WITH_LINE_RE = /^[^/\\:?#]+\.[A-Za-z0-9]+:\d+(?::\d+)?$/u;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const LINE_SUFFIX_RE = /:\d+(?::\d+)?$/u;

export function markdownUrlTransform(url: string): string {
  return FILE_WITH_LINE_RE.test(url) || /^file:\/\//iu.test(url) ? url : defaultUrlTransform(url);
}

export function filePathFromHref(href: string | undefined): string | undefined {
  if (!href || href.startsWith("#") || href.startsWith("?") || href.startsWith("//")) return undefined;
  const path = href.replace(/^file:\/\/(?:localhost)?(?=\/)/iu, "");
  if (SCHEME_RE.test(path) && !FILE_WITH_LINE_RE.test(path)) return undefined;
  const bare = path.replace(/[?#].*$/u, "").replace(LINE_SUFFIX_RE, "");
  try {
    return decodeURIComponent(bare) || undefined;
  } catch {
    return bare || undefined;
  }
}

export function resolveLinkedFile(path: string, directory: string): string {
  if (directory === "" || !/^(?:[\\/~]|[A-Za-z]:)/u.test(directory)) {
    if (/^[/~]/u.test(path)) return path;
    return (fromFolder(path, `/${directory}`) ?? path).replace(/^\//u, "");
  }
  return resolveTerminalFilePath(path, directory);
}

export function pathInWorkspace(path: string, workspace: string): string {
  const absolute = resolveTerminalFilePath(path, workspace);
  const root = `${workspace.replace(/\/+$/u, "")}/`;
  return absolute.startsWith(root) ? absolute.slice(root.length) : absolute;
}

export function MarkdownLink({
  node: _node,
  href,
  children,
  ...rest
}: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const openFile = useContext(OpenFileLinkContext);
  const path = filePathFromHref(href);
  const onClick = path
    ? (event: MouseEvent<HTMLAnchorElement>): void => {
        event.preventDefault();
        openFile?.(path);
      }
    : undefined;
  return (
    <a {...rest} href={href} onClick={onClick}>
      {children}
    </a>
  );
}
