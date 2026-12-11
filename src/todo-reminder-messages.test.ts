import { describe, expect, it } from "vitest";
import { TODO_REMINDER_BODY, TODO_REMINDER_TITLE } from "../shared/todo-reminder";
import { MESSAGES } from "./i18n-messages";

// The reminder's notice row is drawn with t(title) and t(content), which look the Korean text up
// as a key. The constants live in shared/, so nothing here fails when they change on their own.
describe("todo reminder notice text", () => {
  it("has an English translation for the title and the body the transcript shows", () => {
    expect(MESSAGES[TODO_REMINDER_TITLE]).toBeTruthy();
    expect(MESSAGES[TODO_REMINDER_BODY]).toBeTruthy();
  });
});
