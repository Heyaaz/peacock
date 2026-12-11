import type { RemoteTerminalViewEnd } from "../../shared/remote-protocol";
import { t } from "../i18n";

/** Why a read of another computer's terminal failed, as the person reads it: the host's status says which case. */
export function remoteTerminalProblem(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 409) return t("데스크톱에서 먼저 이 터미널을 여세요.");
  if (status === 410) return t("이 터미널은 종료되었습니다.");
  if (status === 403) return t("이 기기에서는 이 터미널을 볼 수 없습니다. 데스크톱에서 터미널 권한을 확인하세요.");
  if (status === 429) return t("화면을 읽는 중입니다. 잠시 후 다시 시도하세요.");
  if (status === 502) return t("다른 컴퓨터가 응답하지 않습니다.");
  return error instanceof Error && error.message ? error.message : t("터미널 화면을 읽지 못했습니다.");
}

/** Why a live view of another computer's terminal ended (mobile M4), as the person reads it. */
export function remoteTerminalEndMessage(end: RemoteTerminalViewEnd): string {
  switch (end.kind) {
    case "exited":
      return t("이 터미널은 종료되었습니다.");
    case "refused":
      if (end.status === 429) return t("이 기기에서 열 수 있는 터미널 수를 넘었습니다. 다른 터미널 화면을 닫고 다시 시도하세요.");
      return remoteTerminalProblem(Object.assign(new Error(end.message), end.status === undefined ? {} : { status: end.status }));
    case "dropped":
      return t("터미널 연결이 끊겼습니다");
    case "closed":
      switch (end.reason) {
        case "access-removed":
          return t("터미널 권한이 바뀌어 연결을 닫았습니다.");
        case "resized":
          return t("데스크톱에서 터미널 크기가 바뀌어 연결을 닫았습니다. 마지막 입력은 보내지 않았습니다. 다시 연결하세요.");
        case "sequence-gap":
          return t("전송 결과를 확인하지 못한 입력이 있어 연결을 닫았습니다. 다시 연결하세요.");
        case "stalled":
          return t("화면을 받는 속도가 너무 느려 연결을 닫았습니다. 다시 연결하세요.");
        case "exited":
          return t("이 터미널은 종료되었습니다.");
        default:
          return t("터미널 연결이 끊겼습니다");
      }
  }
}
