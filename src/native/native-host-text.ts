import type { UiLanguage } from "../../shared/agent-contract";

const ENGLISH: Readonly<Record<string, string>> = {
  "셸": "Shell",
  "확인 필요": "Needs input",
  "실행 중": "Working",
  "실패": "failed",
  "진행 중인 세션 없음": "No active sessions",
  "Peacock 열기": "Open Peacock",
  "새 버전이 나왔습니다. 눌러서 릴리스 페이지를 엽니다.":
    "A new version is out. Click to open the release page.",
};

let language: UiLanguage = "ko";

export function setHostLanguage(next: UiLanguage): void {
  language = next;
}

export function hostText(value: string): string {
  return language === "en" ? (ENGLISH[value] ?? value) : value;
}
