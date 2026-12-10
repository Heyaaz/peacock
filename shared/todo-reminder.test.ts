import { describe, expect, it } from "vitest";
import {
  INITIAL_TODO_REMINDER_STATE,
  isTodoToolName,
  reminderNotSent,
  stepTodoReminder,
  TODO_REMINDER_BODY,
  TODO_REMINDER_MESSAGE,
  TODO_REMINDER_TAG,
  TODO_STALE_STEPS,
  todoReminderBody,
  todoUnfinished,
  type TodoReminderState,
  type TodoReminderStep,
} from "./todo-reminder.js";

const STALE: TodoReminderStep = { calledTools: true, wroteTodo: false, unfinished: true };

/** 스텝을 차례로 먹여, 리마인더가 나간 스텝의 번호(1부터)를 모은다. */
function run(steps: readonly TodoReminderStep[], from: TodoReminderState = INITIAL_TODO_REMINDER_STATE) {
  let state = from;
  const reminded: number[] = [];
  steps.forEach((step, index) => {
    const result = stepTodoReminder(state, step);
    state = result.state;
    if (result.remind) reminded.push(index + 1);
  });
  return { state, reminded };
}

const repeat = (step: TodoReminderStep, count: number): TodoReminderStep[] => Array.from({ length: count }, () => step);

describe("stepTodoReminder", () => {
  it("reminds once on the fifth stale step in a row, and not before", () => {
    expect(TODO_STALE_STEPS).toBe(5);
    expect(run(repeat(STALE, 4)).reminded).toEqual([]);
    expect(run(repeat(STALE, 5)).reminded).toEqual([5]);
  });

  it("reminds once per stale stretch, however long it goes on", () => {
    const { reminded, state } = run(repeat(STALE, 20));
    expect(reminded).toEqual([5]);
    expect(state).toEqual({ stale: 20, reminded: true });
  });

  it("starts counting again when the todo list is written", () => {
    const written: TodoReminderStep = { calledTools: true, wroteTodo: true, unfinished: true };
    expect(run([...repeat(STALE, 4), written, ...repeat(STALE, 4)]).reminded).toEqual([]);
    expect(run([...repeat(STALE, 4), written, ...repeat(STALE, 5)]).reminded).toEqual([10]);
  });

  it("allows a second reminder in a later stretch after an update", () => {
    const written: TodoReminderStep = { calledTools: true, wroteTodo: true, unfinished: true };
    expect(run([...repeat(STALE, 6), written, ...repeat(STALE, 5)]).reminded).toEqual([5, 12]);
  });

  it("does not count steps that call no tool, and keeps the count across them", () => {
    const answer: TodoReminderStep = { calledTools: false, wroteTodo: false, unfinished: true };
    expect(run([...repeat(STALE, 3), answer, answer, ...repeat(STALE, 2)]).reminded).toEqual([7]);
  });

  it("counts nothing while no item is left to do", () => {
    const done: TodoReminderStep = { calledTools: true, wroteTodo: false, unfinished: false };
    expect(run(repeat(done, 12)).reminded).toEqual([]);
    // finishing the list mid-way throws away the count of the stretch before it
    expect(run([...repeat(STALE, 4), done, ...repeat(STALE, 4)]).reminded).toEqual([]);
  });

  it("restarts from the initial state for a new run", () => {
    const first = run(repeat(STALE, 5));
    expect(first.state.reminded).toBe(true);
    expect(run(repeat(STALE, 5), INITIAL_TODO_REMINDER_STATE).reminded).toEqual([5]);
  });

  it("never mutates the state it was given", () => {
    const state: TodoReminderState = { stale: 4, reminded: false };
    stepTodoReminder(state, STALE);
    expect(state).toEqual({ stale: 4, reminded: false });
    expect(INITIAL_TODO_REMINDER_STATE).toEqual({ stale: 0, reminded: false });
  });

  it("takes the threshold as a parameter", () => {
    expect(stepTodoReminder({ stale: 1, reminded: false }, STALE, 2)).toEqual({ state: { stale: 2, reminded: true }, remind: true });
  });
});

describe("todoUnfinished", () => {
  it("is true while any item is not completed or abandoned", () => {
    expect(todoUnfinished([{ tasks: [{ status: "completed" }, { status: "in_progress" }] }])).toBe(true);
    expect(todoUnfinished([{ tasks: [{ status: "completed" }] }, { tasks: [{}] }])).toBe(true);
    expect(todoUnfinished([{ tasks: [{ status: "Pending " }] }])).toBe(true);
    expect(todoUnfinished([{ tasks: [{ status: "blocked-by-something-new" }] }])).toBe(true);
  });

  it("is false for a finished, empty or missing list", () => {
    expect(todoUnfinished([{ tasks: [{ status: "completed" }, { status: "abandoned" }] }])).toBe(false);
    expect(todoUnfinished([{ tasks: [] }])).toBe(false);
    expect(todoUnfinished([])).toBe(false);
    expect(todoUnfinished(undefined)).toBe(false);
  });
});

describe("todoReminderBody", () => {
  it("recognizes the message the app sends and returns its body", () => {
    expect(TODO_REMINDER_MESSAGE.startsWith(TODO_REMINDER_TAG)).toBe(true);
    expect(todoReminderBody(TODO_REMINDER_MESSAGE)).toBe(TODO_REMINDER_BODY);
    // omp may hand the text back with whitespace around it
    expect(todoReminderBody(`  ${TODO_REMINDER_MESSAGE} \n`)).toBe(TODO_REMINDER_BODY);
  });

  it("leaves what the person wrote alone, even when it starts with the same tag", () => {
    expect(todoReminderBody("todo를 갱신해 줘")).toBeUndefined();
    expect(todoReminderBody(`먼저 ${TODO_REMINDER_TAG}`)).toBeUndefined();
    expect(todoReminderBody("")).toBeUndefined();
    // the tag alone, or the tag with words the app never sent, is the person's message
    expect(todoReminderBody(TODO_REMINDER_TAG)).toBeUndefined();
    expect(todoReminderBody(`${TODO_REMINDER_TAG} 다른 문구`)).toBeUndefined();
    expect(todoReminderBody(`${TODO_REMINDER_MESSAGE} 그리고 하나 더`)).toBeUndefined();
  });
});

describe("reminderNotSent", () => {
  it("takes the reminder back, so the stretch can be reminded again, and keeps the count", () => {
    const given = run(repeat(STALE, 5));
    expect(given.state).toEqual({ stale: 5, reminded: true });
    const retried = reminderNotSent(given.state);
    expect(retried).toEqual({ stale: 5, reminded: false });
    // the next stale step is the one that reminds
    expect(stepTodoReminder(retried, STALE)).toEqual({ state: { stale: 6, reminded: true }, remind: true });
  });

  it("leaves a state that was not reminded as it is", () => {
    const state: TodoReminderState = { stale: 2, reminded: false };
    expect(reminderNotSent(state)).toBe(state);
  });
});

describe("isTodoToolName", () => {
  it("knows omp's and GJC's todo tools", () => {
    expect(isTodoToolName("todo")).toBe(true);
    expect(isTodoToolName("todo_write")).toBe(true);
    expect(isTodoToolName("bash")).toBe(false);
    expect(isTodoToolName(undefined)).toBe(false);
  });
});
