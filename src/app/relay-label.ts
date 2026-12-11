import { t } from "../i18n";

/**
 * Relay server addresses as the 기기 연결 page shows them.
 *
 * A default relay is a shared service address, not something the user chose, so the
 * page names it instead of printing its host. A relay the user configured is shown as
 * the address they typed: it is the only thing that tells two custom relays apart.
 * There may be no default at all (`MeshState.defaultRelayUrl` is then ""), and a page
 * that called nothing "기본" would otherwise promise a relay that does not exist.
 */

function normalizeRelayUrl(url: string): string {
  return url
    .trim()
    .replace(/^wss:\/\//u, "https://")
    .replace(/^ws:\/\//u, "http://")
    .replace(/\/+$/u, "");
}

/** Whether `url` is the default relay, written either way (ws/https, trailing slash). */
export function isDefaultRelay(url: string | undefined, defaultUrl: string | undefined): boolean {
  if (!url?.trim() || !defaultUrl?.trim()) return false;
  return normalizeRelayUrl(url) === normalizeRelayUrl(defaultUrl);
}

export function relayLabel(url: string | undefined, defaultUrl: string | undefined): string {
  if (!url?.trim()) return defaultUrl?.trim() ? t("기본 중계 서버") : t("아직 설정 안 됨");
  return isDefaultRelay(url, defaultUrl) ? t("기본 중계 서버") : url.trim();
}

/**
 * The relay this Mac would use without being told one: its own saved address, else the
 * default. Empty when there is neither, and then the host refuses to go on the relay,
 * issue a code, or look one up (it throws "중계 서버 주소를 먼저 입력해 주세요."), so the
 * page disables those controls first.
 */
export function savedRelay(hostRelayUrl: string | undefined, defaultUrl: string | undefined): string {
  return hostRelayUrl?.trim() || defaultUrl?.trim() || "";
}
