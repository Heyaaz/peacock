import type { SessionShortcut } from "../../shared/settings-ipc";

export const DEEP_LINK_PROTOCOL = "themis:";
export const LEGACY_DEEP_LINK_PROTOCOLS = ["peacock:", "gajae:"] as const;
const DEEP_LINK_PROTOCOLS: readonly string[] = [DEEP_LINK_PROTOCOL, ...LEGACY_DEEP_LINK_PROTOCOLS];
export const DEEP_LINK_PROMPT_LIMIT = 20_000;
const SESSION_ID_LIMIT = 256;

export type DirectoryCheck = (candidate: string) => boolean | Promise<boolean>;

export function resolveAbsolutePath(value: string): string {
  const segments: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return `/${segments.join("/")}`;
}

export async function sessionShortcutForDeepLink(
  url: string,
  isDirectory: DirectoryCheck,
): Promise<SessionShortcut | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!DEEP_LINK_PROTOCOLS.includes(parsed.protocol)) return undefined;
  if (parsed.hostname === "new" && (parsed.pathname === "" || parsed.pathname === "/"))
    return newSessionLink(parsed.searchParams, isDirectory);
  if (parsed.hostname === "session") return openSessionLink(parsed.pathname);
  return undefined;
}

export function deepLinksInArgv(argv: readonly string[]): string[] {
  return argv.filter((argument) =>
    DEEP_LINK_PROTOCOLS.some((protocol) => argument.startsWith(`${protocol}//`)),
  );
}

async function newSessionLink(
  query: URLSearchParams,
  isDirectory: DirectoryCheck,
): Promise<SessionShortcut> {
  const prompt = query.get("prompt") ?? "";
  if (prompt.length > DEEP_LINK_PROMPT_LIMIT)
    return { type: "invalidLink", reason: { kind: "prompt", limit: DEEP_LINK_PROMPT_LIMIT } };
  const requested = query.get("path");
  if (requested !== null && !(requested.startsWith("/") && (await isDirectory(requested))))
    return { type: "invalidLink", reason: { kind: "path", path: requested.slice(0, 512) } };
  return {
    type: "new",
    prefill: {
      ...(requested !== null ? { workspace: resolveAbsolutePath(requested) } : {}),
      ...(prompt.trim() ? { prompt } : {}),
    },
  };
}

function openSessionLink(pathname: string): SessionShortcut {
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(pathname.replace(/^\//u, ""));
  } catch {
    return { type: "invalidLink", reason: { kind: "session" } };
  }
  if (!sessionId || sessionId.length > SESSION_ID_LIMIT || sessionId.includes("/"))
    return { type: "invalidLink", reason: { kind: "session" } };
  return { type: "open", sessionId };
}
