/*
 * 멈춰 있는 todo 목록에 에이전트가 받는 리마인더의 판정.
 *
 * 발상과 규칙은 OpenBot(https://github.com/CopilotKit/openbot, MIT License)의
 * `shared/plan-reminder.ts`를 옮겨 왔다. OpenBot은 모델에 보내는 메시지 목록을 다시 훑어
 * 리마인더가 들어갈 자리를 계산하지만, Peacock은 에이전트의 메시지를 만들지 않고 스텝이 끝날 때
 * 이벤트를 하나씩 받으므로 같은 규칙을 이전 상태 + 스텝 하나를 받는 reducer로 바꿨다.
 *
 * 규칙. 미완료 항목이 있는 todo에서 도구를 부르면서 todo는 쓰지 않은 스텝은 정체 스텝이다.
 * 정체 스텝이 연속 `TODO_STALE_STEPS`번 쌓이면 리마인더를 한 번 낸다. todo가 갱신되면 세는 것도,
 * 낸 기록도 처음부터 다시 시작해, 한 정체 구간에는 리마인더가 한 번만 나간다. 사람이 새로 말을
 * 걸면(새 실행) 이 작업의 todo는 끝난 것으로 보고 역시 처음부터 시작한다.
 *
 * 이 파일은 순수 함수만 둔다. 리마인더를 실제로 보내는 일(steer)과 트랜스크립트에서 알아보는
 * 일은 백엔드 controller(electron/omp-rpc)가 한다.
 */

/** 리마인더를 내기까지 쌓이는 연속 정체 스텝 수. OpenBot의 `STALE_PLAN_STEPS`와 같다. */
export const TODO_STALE_STEPS = 5;

/**
 * 에이전트가 받는 메시지의 머리말. steer는 대화에 사용자 메시지로 남으므로, 트랜스크립트가
 * 리마인더를 알아보고 사용자 말풍선 대신 시스템 알림으로 그린다(`todoReminderBody`). 머리말만으로는
 * 알아보지 않는다: 사용자가 같은 머리말로 시작하는 글을 쓸 수도 있다.
 */
export const TODO_REMINDER_TAG = "[Peacock todo 알림]";

/** 리마인더의 본문. 트랜스크립트의 알림 행도 이 문장을 그대로 보여 준다. */
export const TODO_REMINDER_BODY =
  "todo 목록이 한동안 갱신되지 않았습니다. 끝낸 항목은 완료로, 지금 하는 항목은 진행 중으로 표시해 todo를 다시 보내 주세요. 다음 도구 호출과 같은 스텝에서 해도 됩니다.";

/** 트랜스크립트의 알림 행 제목. */
export const TODO_REMINDER_TITLE = "todo 알림";

/** 에이전트에게 steer로 보내는 메시지 전체. */
export const TODO_REMINDER_MESSAGE = `${TODO_REMINDER_TAG} ${TODO_REMINDER_BODY}`;

/**
 * 이 앱이 에이전트에게 실제로 보낸 적이 있는 리마인더의 전체 문구와, 알림 행이 보여 줄 본문.
 * 문구를 바꿀 때는 이전 문구를 지우지 말고 여기에 남긴다. 그래야 이전 버전이 보낸 세션의 리마인더를
 * 계속 알아본다.
 */
const SENT_TODO_REMINDERS: ReadonlyMap<string, string> = new Map([[TODO_REMINDER_MESSAGE, TODO_REMINDER_BODY]]);

/**
 * 텍스트가 이 앱이 보낸 리마인더면 그 본문을, 아니면 undefined를 돌려준다. 보낸 적 있는 문구와 글자
 * 그대로 같을 때만 알아본다. 머리말로 시작하는 글을 모두 알림으로 그리면 사용자가 직접 쓴 글이
 * 사라지고 시스템 알림처럼 보이게 된다.
 *
 * 한계: omp는 steer를 보낸 쪽 표시 없이 사용자 메시지로 적으므로, 세션 파일에서는 사용자가 이 문구를
 * 그대로 베껴 보낸 글과 앱이 보낸 리마인더를 가를 수 없다.
 */
export function todoReminderBody(text: string): string | undefined {
  return SENT_TODO_REMINDERS.get(text.trim());
}

/** 에이전트의 todo 도구 이름. omp는 `todo`, GJC는 `todo_write`다. */
export function isTodoToolName(name: unknown): boolean {
  return name === "todo" || name === "todo_write";
}

/** 끝난 것으로 치는 항목 상태. 그 밖의 값(모르는 상태 포함)은 아직 안 끝난 것으로 본다. */
const FINISHED_STATUSES: ReadonlySet<string> = new Set(["completed", "abandoned"]);

/** todo 목록에 끝나지 않은 항목이 하나라도 있는지. 항목이 없으면 거짓이다. */
export function todoUnfinished(
  phases: readonly { tasks: readonly { status?: string }[] }[] | undefined,
): boolean {
  return (
    phases?.some((phase) =>
      phase.tasks.some((task) => !FINISHED_STATUSES.has(task.status?.trim().toLowerCase() ?? "pending")),
    ) ?? false
  );
}

/** 한 실행 동안 이어서 들고 가는 상태. */
export interface TodoReminderState {
  /** 연속 정체 스텝 수. */
  stale: number;
  /** 이번 정체 구간에 리마인더를 이미 냈는지. */
  reminded: boolean;
}

export const INITIAL_TODO_REMINDER_STATE: TodoReminderState = { stale: 0, reminded: false };

/** 에이전트가 한 스텝(모델 호출 한 번과 그 도구 실행)을 마쳤을 때 알려지는 것. */
export interface TodoReminderStep {
  /** 이 스텝이 도구를 불렀는가. 도구 없이 답만 한 스텝은 실행의 끝이라 세지 않는다. */
  calledTools: boolean;
  /** 부른 도구 중에 todo 도구가 있었는가. */
  wroteTodo: boolean;
  /** 이 스텝이 끝난 시점의 todo 목록에 끝나지 않은 항목이 있는가. */
  unfinished: boolean;
}

/**
 * 스텝 하나를 반영한 다음 상태와, 지금 리마인더를 내야 하는지. 리마인더는 다섯 번째 정체 스텝이
 * 끝난 직후 한 번 나가, 에이전트의 다음 스텝이 받는다.
 */
export function stepTodoReminder(
  state: TodoReminderState,
  step: TodoReminderStep,
  threshold: number = TODO_STALE_STEPS,
): { state: TodoReminderState; remind: boolean } {
  if (!step.calledTools) return { state, remind: false };
  // todo를 새로 썼거나 챙길 항목이 없으면 정체가 아니다: 처음부터 다시 센다.
  if (step.wroteTodo || !step.unfinished) return { state: INITIAL_TODO_REMINDER_STATE, remind: false };
  const stale = state.stale + 1;
  if (stale >= threshold && !state.reminded) return { state: { stale, reminded: true }, remind: true };
  return { state: { stale, reminded: state.reminded }, remind: false };
}

/**
 * 리마인더를 내야 했지만 보내지 못했을 때(실행 중이 아니거나 steer가 거절됐을 때)의 상태. 낸 것으로
 * 치지 않아, 정체가 이어지면 다음 스텝이 다시 시도한다. 세던 스텝 수는 그대로 둔다.
 */
export function reminderNotSent(state: TodoReminderState): TodoReminderState {
  return state.reminded ? { ...state, reminded: false } : state;
}
