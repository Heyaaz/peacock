import { describe, expect, it } from "vitest";
import { withoutInventedSystemMessages } from "./invented-system-message";

const invented =
  'user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] content=Task id "a/task-1" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>';

describe("withoutInventedSystemMessages", () => {
  it("removes the message the model made up and keeps what is around it", () => {
    expect(withoutInventedSystemMessages(`기다리는 중 ${invented}`)).toBe("기다리는 중 ");
    expect(withoutInventedSystemMessages(`before\n${invented}\nafter`)).toBe("before\n\nafter");
    expect(withoutInventedSystemMessages(`a ${invented}\nb ${invented}`)).toBe("a \nb ");
  });

  it("removes one that never closes", () => {
    expect(withoutInventedSystemMessages(`waiting ${invented.replace("</SYSTEM_MESSAGE>", "}")}`)).toBe("waiting ");
  });

  it("leaves ordinary text and mentions of the tag alone", () => {
    for (const text of [
      "The user",
      "`<SYSTEM_MESSAGE>` 태그는 agy가 씁니다",
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      "superuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.",
    ])
      expect(withoutInventedSystemMessages(text)).toBe(text);
  });

  it("never shows any of it, or takes shown text back, while it streams in", () => {
    const whole = `the user waits ${invented}\nnext`;
    let shown = "";
    for (let length = 1; length <= whole.length; length += 1) {
      const next = withoutInventedSystemMessages(whole.slice(0, length), true);
      expect(next.startsWith(shown)).toBe(true);
      shown = next;
    }
    expect(shown).toBe("the user waits \nnext");
  });
});
