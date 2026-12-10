/**
 * Relay addresses are shown in the mesh UI. The default relay is a shared
 * service address, not something the user chose, so the UI names it instead of
 * printing its host. A relay the user configured is shown as the address they
 * typed: it is the only thing that tells two custom relays apart.
 */
export const DEFAULT_RELAY_LABEL = "기본 릴레이";

function normalizeRelayUrl(url: string): string {
  return url
    .trim()
    .replace(/^wss:\/\//u, "https://")
    .replace(/^ws:\/\//u, "http://")
    .replace(/\/+$/u, "");
}

export function relayLabel(
  url: string | undefined,
  defaultUrl: string | undefined,
): string {
  if (!url) return DEFAULT_RELAY_LABEL;
  if (!defaultUrl) return url;
  return normalizeRelayUrl(url) === normalizeRelayUrl(defaultUrl)
    ? DEFAULT_RELAY_LABEL
    : url;
}
