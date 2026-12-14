import { describe, expect, it } from "vitest";
import { TODO_REMINDER_BODY, TODO_REMINDER_TITLE } from "../shared/todo-reminder";
import { MESSAGES } from "./i18n-messages";

describe("todo reminder notice text", () => {
  it("has an English translation for the title and the body the transcript shows", () => {
    expect(MESSAGES[TODO_REMINDER_TITLE]).toBeTruthy();
    expect(MESSAGES[TODO_REMINDER_BODY]).toBeTruthy();
  });
});
