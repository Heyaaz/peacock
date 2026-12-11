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
