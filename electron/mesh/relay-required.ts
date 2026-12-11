import { hostText } from "../host-text.js";

/**
 * The relay address a dial or a registration needs, or a thrown message that says to enter one (#293). Peacock has no
 * shared default relay, so an empty address means the person has not named one yet, and the old fallback to a hosted
 * relay would have connected them to a server they never picked.
 */
export function requireRelayUrl(relayUrl: string | undefined): string {
  const trimmed = relayUrl?.trim() ?? "";
  if (trimmed === "") throw new Error(hostText("중계 서버 주소를 먼저 입력해 주세요."));
  return trimmed;
}
