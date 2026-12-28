import type { UiLanguage } from "../../shared/agent-contract";
import { ENDABLE_WORKFLOWS } from "../../shared/session-progress";

export const END_WORKFLOW_DETAIL =
  "진행 상태가 지워지고, 진행 중인 응답이 있으면 함께 중지됩니다.";

export function endWorkflowMessage(skill: string): string {
  return `${skill} 워크플로를 끝낼까요?`;
}

const ENGLISH: Readonly<Record<string, string>> = {
  "세션을 삭제할까요?": "Delete this session?",
  "셸": "Shell",
  "omp에서 이 계정을 로그아웃할까요?": "Sign this account out of omp?",
  "omp가 저장한 자격 증명을 지웁니다.": "Removes the credential omp stored.",
  "로그아웃": "Sign out",
  "터미널 세션을 삭제할까요?": "Delete this terminal session?",
  "백그라운드 터미널을 모두 종료할까요?": "End all background terminals?",
  "앱을 닫아도 계속 실행되던 터미널 세션의 셸과 그 안의 프로그램을 모두 종료합니다.":
    "Ends every terminal session's shell that kept running after the app closed, and every program in them.",
  "모두 종료": "End all",
  "설치되어 있지 않습니다": "Not installed",
  "실행 파일은 있지만 버전 확인에 실패했습니다": "Found, but its version check failed",
  "설정한 실행 파일을 쓸 수 없습니다": "The executable set in Settings cannot be run",
  "알 수 없는 에이전트입니다": "Unknown agent",
  "herdr-core를 쓸 수 없어 앱 안에서 셸을 열었습니다. 앱을 닫으면 이 셸은 종료됩니다.":
    "herdr-core is unavailable, so this shell runs inside the app and ends when the app quits.",
  "이 세션에서 실행 중인 셸과 프로그램을 종료합니다.":
    "Ends the shell and any program running in this session.",
  "이 세션을 목록에서 숨길까요? GJC의 기록은 삭제되지 않습니다.":
    "Hide this session from the list? GJC's history is not deleted.",
  "이 세션을 압축할까요? 대화 기록이 다시 작성됩니다.":
    "Compact this session? The conversation history will be rewritten.",
  "이 목표를 완료로 표시할까요?": "Mark this goal complete?",
  "이 목표를 삭제할까요?": "Delete this goal?",
  "GJC 프로세스를 종료하고 대화 기록까지 삭제합니다. 목록에서만 숨기지 않습니다.":
    "Stops the session's GJC process and deletes the conversation history. It is not merely hidden from the list.",
  "다른 곳에서 실행 중인 GJC가 이 세션을 열고 있습니다. 삭제하면 그 GJC를 종료하고 대화 기록까지 삭제합니다. 그 GJC가 하던 작업은 중단됩니다.":
    "Another running GJC has this session open. Deleting stops that GJC and deletes the conversation history; whatever it was doing stops.",
  "GJC 종료 후 삭제": "Stop GJC and delete",
  "목록에서 지우고 이 세션의 omp를 종료합니다. omp의 세션 파일은 omp 기록에 남아 터미널에서 이어 갈 수 있습니다.":
    "Removes the session from the list and stops its omp. omp's session file stays in omp's history, where a terminal can resume it.",
  "GJC 설정을 바꿀까요?": "Change these GJC settings?",
  "터미널의 GJC에도 같이 적용됩니다.": "They apply to GJC in the terminal too.",
  "프로젝트 폴더 선택": "Choose project folder",
  "취소": "Cancel",
  "계속": "Continue",
  "삭제": "Delete",
  "숨기기": "Hide",
  "완료": "Complete",
  "압축": "Compact",
  "허용": "Allow",
  "커밋": "Commit",
  "추가": "Add",
  "제거": "Remove",
  "켜기": "Turn on",
  "끄기": "Turn off",
  "설치": "Install",
  "만들기": "Create",
  "실행": "Run",
  "정리": "Clean up",
  "적용": "Apply",
  "저장": "Save",
  "이 세션의 worktree도 지울까요?": "Remove this session's worktree too?",
  "worktree도 지우기": "Remove the worktree too",
  "남겨 두기": "Keep it",
  "끝난 워커를 정리할까요?": "Clean up finished workers?",
  "워커 세션 {0}개를 삭제합니다": "Worker sessions to delete: {0}",
  "워커 worktree {0}개를 삭제합니다": "Worker worktrees to remove: {0}",
  "Git이 무시하는 파일(.env, 빌드 결과 등)도 worktree와 함께 지워집니다":
    "Files Git ignores (.env, build output and so on) are removed with the worktree",
  "확인이 필요한 워커 {0}개는 남겨 둡니다": "Workers kept for you to check: {0}",
  "worktree 폴더가 이미 없어 Git의 기록만 정리합니다: {0}": "The worktree folder is already gone; only Git's record of it is cleaned up: {0}",
  "worktree 삭제: {0} (커밋하지 않은 변경 {1}개가 사라집니다)": "Remove worktree: {0} ({1} uncommitted changes will be lost)",
  "worktree 삭제: {0}": "Remove worktree: {0}",
  "브랜치에 속하지 않은 커밋 {0}개가 사라집니다": "{0} commits that are on no branch will be lost",
  "브랜치 삭제: {0} (push하지 않은 커밋 {1}개가 사라집니다)": "Delete branch: {0} ({1} unpushed commits will be lost)",
  "브랜치 삭제: {0}": "Delete branch: {0}",
  "브랜치 {0}은(는) 그대로 둡니다": "Branch {0} stays",
  "세션은 지우기로 했습니다. 남겨 두기를 고르면 worktree와 브랜치는 그대로 둡니다.": "The session is being deleted. Keeping it leaves the worktree and branch as they are.",
  "setup 스크립트를 저장할까요? 이 프로젝트의 새 worktree를 만들 때마다 실행됩니다.":
    "Save this setup script? It runs every time a new worktree of this project is created.",
  "업데이트": "Update",
  "이 도구 실행을 허용할까요?": "Allow this tool action?",
  "이번만 허용": "Allow once",
  "항상 허용": "Always allow",
  "거절": "Reject",
  "항상 거절": "Always reject",
  "스테이징된 변경을 커밋할까요?": "Commit the staged changes?",
  "커밋을 push할까요?": "Push the commits?",
  "{0}에 push하고 upstream으로 연결합니다": "Pushes to {0} and sets it as the upstream",
  "Pull request를 만들까요?": "Create this pull request?",
  "포크의 상위 저장소에 올립니다": "Opened in the fork's parent repository",
  "PR 만들기": "Create PR",
  "MCP 서버를 추가할까요?": "Add this MCP server?",
  "MCP 서버를 제거할까요?": "Remove this MCP server?",
  "플러그인을 켤까요?": "Enable this plugin?",
  "플러그인을 끌까요?": "Disable this plugin?",
  "플러그인을 설치할까요? 패키지 코드가 설치되고 실행할 수 있게 됩니다. 신뢰하는 정확한 버전인지 확인하세요.":
    "Install this plugin? Its package code will be installed and able to run. Make sure this is the exact version you trust.",
  "플러그인을 제거할까요? 설치된 코드가 삭제됩니다.": "Remove this plugin? Its installed code will be deleted.",
  "자동화를 만들까요?": "Create this automation?",
  "자동화를 켤까요?": "Enable this automation?",
  "자동화를 끌까요?": "Disable this automation?",
  "자동화를 삭제할까요? 되돌릴 수 없습니다.": "Delete this automation? This cannot be undone.",
  "자동화를 지금 실행할까요?": "Run this automation now?",
  "런타임 설정을 적용할까요? GJC 연결이 다시 시작될 수 있습니다.":
    "Apply runtime settings? The GJC connection may restart.",
  "GJC를 업데이트할까요? 업데이트 후 GJC runtime이 다시 연결됩니다.":
    "Update GJC? The GJC runtime will reconnect after the update.",
  "Peacock을 새 버전으로 바꾸고 앱을 다시 열까요? 지금 열린 세션은 앱이 다시 뜬 뒤에도 남아 있습니다.":
    "Replace Peacock with the new version and reopen it? Your sessions are still there after it restarts.",
  "확인 필요": "Needs input",
  "실행 중": "Working",
  "실패": "failed",
  "진행 중인 세션 없음": "No active sessions",
  "Peacock 열기": "Open Peacock",
  "새 버전이 나왔습니다. 눌러서 릴리스 페이지를 엽니다.":
    "A new version is out. Click to open the release page.",
  "CI 실패: {0}": "CI failed: {0}",
  "CI 실패 {0}건: {1}": "{0} CI failures: {1}",
  "새 리뷰 {0}건: {1}": "{0} new reviews: {1}",
  "{0} 외 {1}건": "{0} and {1} more",
  "{0}님이 승인했습니다": "{0} approved",
  "{0}님이 변경을 요청했습니다": "{0} requested changes",
  "{0}님이 리뷰를 남겼습니다": "{0} left a review",
  "PR 감시 묶음": "PR watch digest",
  "찾아온 것 {0}개를 모았습니다. 눌러서 Inbox를 엽니다.": "{0} findings gathered. Click to open the Inbox.",
  "에이전트가 브라우저에서 도움을 요청했습니다": "An agent asked for your help in the browser",
  "사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.": "There is a step only you can do. Click to open the browser.",
  "에이전트: \"{0}\"": "Agent: \"{0}\"",
  "채택하지 않은 시도를 정리할까요?": "Clean up the attempts that were not adopted?",
  "병렬 실행 시도를 모두 정리할까요?": "Clean up every attempt of this parallel run?",
  [END_WORKFLOW_DETAIL]: "Its progress is cleared, and any response still running stops with it.",
  "끝내기": "End",
  "중계 서버 주소를 먼저 입력해 주세요.": "Enter a relay server address first.",
  "[Peacock] 맡긴 위임이 끝났습니다: {0}. wait 도구로 결과를 받으세요.":
    "[Peacock] Delegations finished: {0}. Collect the results with the wait tool.",
  ...Object.fromEntries(
    ENDABLE_WORKFLOWS.map((skill) => [
      endWorkflowMessage(skill),
      `End the ${skill} workflow?`,
    ]),
  ),
};

let language: UiLanguage = "ko";

export function setHostLanguage(next: UiLanguage): void {
  language = next;
}

export function hostText(value: string): string {
  return language === "en" ? (ENGLISH[value] ?? value) : value;
}

export function hostFormat(template: string, values: readonly (string | number)[]): string {
  return hostText(template).replace(/\{(\d+)\}/gu, (match, index: string) => String(values[Number(index)] ?? match));
}

export function delegationCleanupConfirmation(summary: {
  sessions: number;
  worktrees: number;
  kept: number;
}): { message: string; detail: string } {
  const detail = [
    hostFormat("워커 세션 {0}개를 삭제합니다", [summary.sessions]),
    ...(summary.worktrees > 0 ? [hostFormat("워커 worktree {0}개를 삭제합니다", [summary.worktrees])] : []),
    ...(summary.worktrees > 0
      ? [hostText("Git이 무시하는 파일(.env, 빌드 결과 등)도 worktree와 함께 지워집니다")]
      : []),
    ...(summary.kept > 0 ? [hostFormat("확인이 필요한 워커 {0}개는 남겨 둡니다", [summary.kept])] : []),
  ].join("\n");
  return { message: hostText("끝난 워커를 정리할까요?"), detail };
}
