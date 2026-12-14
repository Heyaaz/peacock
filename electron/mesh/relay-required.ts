import { hostText } from "../host-text.js";

export function requireRelayUrl(relayUrl: string | undefined): string {
  const trimmed = relayUrl?.trim() ?? "";
  if (trimmed === "") throw new Error(hostText("중계 서버 주소를 먼저 입력해 주세요."));
  return trimmed;
}
