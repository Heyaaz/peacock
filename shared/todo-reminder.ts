/*
 * 멈춰 있는 todo 목록에 에이전트가 받는 리마인더의 판정.
 *
 * 발상과 규칙은 OpenBot(https://github.com/CopilotKit/openbot, MIT License)의
 * `shared/plan-reminder.ts`를 옮겨 왔다. OpenBot은 모델에 보내는 메시지 목록을 다시 훑어
 * 리마인더가 들어갈 자리를 계산하지만, Themis는 에이전트의 메시지를 만들지 않고 스텝이 끝날 때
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

export const TODO_REMINDER_TAG = "[Themis todo 알림]";
export const OLD_TODO_REMINDER_TAG = "[Peacock todo 알림]";

export const TODO_REMINDER_BODY =
  "todo 목록이 한동안 갱신되지 않았습니다. 끝낸 항목은 완료로, 지금 하는 항목은 진행 중으로 표시해 todo를 다시 보내 주세요. 다음 도구 호출과 같은 스텝에서 해도 됩니다.";

export const TODO_REMINDER_TITLE = "todo 알림";

export const TODO_REMINDER_MESSAGE = `${TODO_REMINDER_TAG} ${TODO_REMINDER_BODY}`;

const SENT_TODO_REMINDERS: ReadonlyMap<string, string> = new Map([
  [TODO_REMINDER_MESSAGE, TODO_REMINDER_BODY],
  [`${OLD_TODO_REMINDER_TAG} ${TODO_REMINDER_BODY}`, TODO_REMINDER_BODY],
]);

export function todoReminderBody(text: string): string | undefined {
  return SENT_TODO_REMINDERS.get(text.trim());
}

export function isTodoToolName(name: unknown): boolean {
  return name === "todo" || name === "todo_write";
}

const FINISHED_STATUSES: ReadonlySet<string> = new Set(["completed", "abandoned"]);

export function todoUnfinished(
  phases: readonly { tasks: readonly { status?: string }[] }[] | undefined,
): boolean {
  return (
    phases?.some((phase) =>
      phase.tasks.some((task) => !FINISHED_STATUSES.has(task.status?.trim().toLowerCase() ?? "pending")),
    ) ?? false
  );
}

export interface TodoReminderState {
  stale: number;
  reminded: boolean;
}

export const INITIAL_TODO_REMINDER_STATE: TodoReminderState = { stale: 0, reminded: false };

export interface TodoReminderStep {
  calledTools: boolean;
  wroteTodo: boolean;
  unfinished: boolean;
}

export function stepTodoReminder(
  state: TodoReminderState,
  step: TodoReminderStep,
  threshold: number = TODO_STALE_STEPS,
): { state: TodoReminderState; remind: boolean } {
  if (!step.calledTools) return { state, remind: false };
  if (step.wroteTodo || !step.unfinished) return { state: INITIAL_TODO_REMINDER_STATE, remind: false };
  const stale = state.stale + 1;
  if (stale >= threshold && !state.reminded) return { state: { stale, reminded: true }, remind: true };
  return { state: { stale, reminded: state.reminded }, remind: false };
}

export function reminderNotSent(state: TodoReminderState): TodoReminderState {
  return state.reminded ? { ...state, reminded: false } : state;
}
