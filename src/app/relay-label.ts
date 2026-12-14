import { t } from "../i18n";


function normalizeRelayUrl(url: string): string {
  return url
    .trim()
    .replace(/^wss:\/\//u, "https://")
    .replace(/^ws:\/\//u, "http://")
    .replace(/\/+$/u, "");
}

export function isDefaultRelay(url: string | undefined, defaultUrl: string | undefined): boolean {
  if (!url?.trim() || !defaultUrl?.trim()) return false;
  return normalizeRelayUrl(url) === normalizeRelayUrl(defaultUrl);
}

export function relayLabel(url: string | undefined, defaultUrl: string | undefined): string {
  if (!url?.trim()) return defaultUrl?.trim() ? t("기본 중계 서버") : t("아직 설정 안 됨");
  return isDefaultRelay(url, defaultUrl) ? t("기본 중계 서버") : url.trim();
}

export function savedRelay(hostRelayUrl: string | undefined, defaultUrl: string | undefined): string {
  return hostRelayUrl?.trim() || defaultUrl?.trim() || "";
}
