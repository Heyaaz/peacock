import { afterEach, describe, expect, it } from "vitest";
import { setLanguageMode } from "../i18n";
import { NOTICE_LIFETIME_MS, appToastPlacement, isAdvisoryMessage, noticeRole, routeAppMessages } from "./app-notices";

afterEach(() => setLanguageMode("ko"));

describe("how a notice is told to a screen reader", () => {
  it("interrupts for an error and waits for a pause for an announcement", () => {
    expect(noticeRole("error")).toBe("alert");
    expect(noticeRole("info")).toBe("status");
  });
});

describe("how long an announcement stays", () => {
  it("is what every message had before errors were told apart", () => {
    expect(NOTICE_LIFETIME_MS).toBe(4_500);
  });
});

const DESKTOP_ONLY = "이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다.";

describe("an error that only says something is not offered here", () => {
  it("is told by its words, in either language", () => {
    expect(isAdvisoryMessage(DESKTOP_ONLY)).toBe(true);
    setLanguageMode("en");
    expect(isAdvisoryMessage("This can only be done in the Peacock desktop app.")).toBe(true);
    expect(isAdvisoryMessage(DESKTOP_ONLY)).toBe(true);
  });

  it("is not a failure that merely mentions the desktop app", () => {
    expect(isAdvisoryMessage("")).toBe(false);
    expect(isAdvisoryMessage("세션을 지우지 못했습니다")).toBe(false);
    expect(isAdvisoryMessage(`${DESKTOP_ONLY} 연결이 끊겼습니다`)).toBe(false);
  });

  it("is shown as an announcement, which closes the error with it", () => {
    expect(routeAppMessages(DESKTOP_ONLY, "")).toEqual({
      error: "",
      notice: DESKTOP_ONLY,
      noticeIsError: true,
      errorIsAdvisory: true,
    });
  });

  it("leaves the announcement that is already up where it is", () => {
    expect(routeAppMessages(DESKTOP_ONLY, "설정은 Peacock 데스크톱 앱에서 열 수 있습니다.")).toMatchObject({
      error: "",
      notice: "설정은 Peacock 데스크톱 앱에서 열 수 있습니다.",
      noticeIsError: false,
      errorIsAdvisory: true,
    });
  });

  it("passes a real error through, and an announcement beside it", () => {
    expect(routeAppMessages("세션을 지우지 못했습니다", "안내")).toEqual({
      error: "세션을 지우지 못했습니다",
      notice: "안내",
      noticeIsError: false,
      errorIsAdvisory: false,
    });
    expect(routeAppMessages("", "")).toMatchObject({ error: "", notice: "", errorIsAdvisory: false });
  });
});

describe("where the notices are drawn", () => {
  const view = {
    gjcOffline: false,
    centerView: "conversation" as const,
    parallelShown: false,
    repositoryShown: false,
    terminalSession: false,
    selectedSession: true,
    surface: "chat" as const,
  };

  it("is over the composer in a conversation, inside its column", () => {
    expect(appToastPlacement(view)).toBe("composer");
  });

  it("is at the bottom of a terminal pane, which has no composer", () => {
    expect(appToastPlacement({ ...view, terminalSession: true })).toBe("pane");
  });

  it("is in the empty screen's own column when nothing is selected", () => {
    expect(appToastPlacement({ ...view, selectedSession: false })).toBe("inline");
  });

  it("is at the bottom of the main column of the screens with neither", () => {
    expect(appToastPlacement({ ...view, centerView: "inbox" })).toBe("column");
    expect(appToastPlacement({ ...view, centerView: "projects" })).toBe("column");
    expect(appToastPlacement({ ...view, centerView: "parallel", parallelShown: true })).toBe("column");
    expect(appToastPlacement({ ...view, centerView: "repository", repositoryShown: true })).toBe("column");
    expect(appToastPlacement({ ...view, gjcOffline: true })).toBe("column");
  });

  it("is not at the bottom of the column while the conversation is hidden behind its terminal view", () => {
    // the composer is in the hidden conversation: notices placed over it could not be seen
    expect(appToastPlacement({ ...view, surface: "terminal" })).toBe("column");
  });

  it("follows the screen that is drawn, not the one that was asked for", () => {
    // a comparison or a repository screen that cannot be drawn falls through to the conversation
    expect(appToastPlacement({ ...view, centerView: "parallel", parallelShown: false })).toBe("composer");
    expect(appToastPlacement({ ...view, centerView: "repository", repositoryShown: false })).toBe("composer");
    expect(appToastPlacement({ ...view, centerView: "parallel", parallelShown: false, selectedSession: false })).toBe("inline");
  });

  it("is the offline screen's before anything else", () => {
    expect(appToastPlacement({ ...view, gjcOffline: true, terminalSession: true })).toBe("column");
  });
});
