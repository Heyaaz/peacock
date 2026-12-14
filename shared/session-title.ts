export const DEFAULT_SESSION_TITLE = "새 세션";

const LEGACY_DEFAULT_SESSION_TITLE = "새 Gajae 세션";

export function isDefaultSessionTitle(title: string | undefined): boolean {
  return title === DEFAULT_SESSION_TITLE || title === LEGACY_DEFAULT_SESSION_TITLE;
}
