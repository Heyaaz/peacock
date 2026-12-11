import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpNotices, NOTICE_REASON_MAX, helpNoticeText } from "./browser-help-notice.js";
import { setHostLanguage } from "./host-text.js";

afterEach(() => setHostLanguage("ko"));

describe("the browser help notification", () => {
  it("says it in Peacock's words and quotes the agent's, cut short, as the agent's", () => {
    const text = helpNoticeText("Sign in to GitHub\nthen press Continue");
    expect(text.title).toBe("에이전트가 브라우저에서 도움을 요청했습니다");
    expect(text.body).toBe(
      '사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.\n에이전트: "Sign in to GitHub then press Continue"',
    );
    const long = helpNoticeText("a".repeat(500)).body.split("\n")[1]!;
    expect(long.length).toBeLessThanOrEqual('에이전트: ""'.length + NOTICE_REASON_MAX);
    expect(long.endsWith('…"')).toBe(true);
    expect(helpNoticeText("").body).toBe("사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.");
    setHostLanguage("en");
    expect(helpNoticeText("Captcha").body).toBe(
      'There is a step only you can do. Click to open the browser.\nAgent: "Captcha"',
    );
  });

  it("closes the notification once its request no longer waits", () => {
    const notices = new HelpNotices<{ close: () => void }>();
    const first = { close: vi.fn() };
    notices.show("pane", "r1", first);
    notices.settle("pane", "r1");
    expect(first.close).not.toHaveBeenCalled();
    notices.settle("other", undefined);
    expect(first.close).not.toHaveBeenCalled();
    notices.settle("pane", undefined);
    expect(first.close).toHaveBeenCalledOnce();
    notices.settle("pane", undefined);
    expect(first.close).toHaveBeenCalledOnce();

    const second = { close: vi.fn() };
    const third = { close: vi.fn() };
    notices.show("pane", "r2", second);
    notices.show("pane", "r3", third);
    expect(second.close).toHaveBeenCalledOnce();
    notices.settle("pane", "r4");
    expect(third.close).toHaveBeenCalledOnce();
  });
});
