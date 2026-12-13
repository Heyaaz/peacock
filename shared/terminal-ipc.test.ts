import { describe, expect, it } from "vitest";
import {
  terminalColorEnvironment,
  terminalColorSchemeModeReply,
  terminalColorSchemeReport,
  terminalDisplayColorReport,
} from "./terminal-ipc.js";

describe("terminal color scheme", () => {
  it("maps the resolved terminal background to COLORFGBG for CLI auto themes", () => {
    expect(terminalColorEnvironment("dark")).toEqual({ COLORFGBG: "15;0" });
    expect(terminalColorEnvironment("light")).toEqual({ COLORFGBG: "0;15" });
    expect(terminalColorEnvironment(undefined)).toEqual({});
  });

  it("reports dark and light to mode 2031 subscribers", () => {
    expect(terminalColorSchemeReport("dark")).toBe("\x1b[?997;1n");
    expect(terminalColorSchemeReport("light")).toBe("\x1b[?997;2n");
  });

  it("answers DECRQM probes for mode 2031", () => {
    expect(terminalColorSchemeModeReply(false)).toBe("\x1b[?2031;2$y");
    expect(terminalColorSchemeModeReply(true)).toBe("\x1b[?2031;1$y");
  });

  it("formats OSC 10/11/12 colour replies for herdr-core display facts", () => {
    expect(
      terminalDisplayColorReport({
        foreground: "#263e49",
        background: "#f3fafc",
        cursor: "#096f79",
      }),
    ).toBe("\x1b]10;rgb:2626/3e3e/4949\x1b\\\x1b]11;rgb:f3f3/fafa/fcfc\x1b\\\x1b]12;rgb:0909/6f6f/7979\x1b\\");
    expect(
      terminalDisplayColorReport({
        foreground: "#ffffff",
        background: "#282c34",
      }),
    ).toBe("\x1b]10;rgb:ffff/ffff/ffff\x1b\\\x1b]11;rgb:2828/2c2c/3434\x1b\\");
  });
});