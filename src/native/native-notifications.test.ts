import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/agent-contract";
import {
  appUpdateNotice,
  browserHelpNotice,
  sendNotice,
  sessionActivityNotice,
  watchNotice,
} from "./native-notifications";
import { setHostLanguage } from "./native-host-text";

afterEach(() => setHostLanguage("ko"));

const event = {
  type: "session.activity" as const,
  sessionId: "s1",
  title: "빌드 고치기",
  unread: true,
  category: "completed" as const,
};

describe("sessionActivityNotice", () => {
  it("names the agent, keeps the body, and opens the session on click", () => {
    expect(
      sessionActivityNotice({
        event,
        session: { runtime: "omp-rpc" },
        preference: DEFAULT_NOTIFICATION_PREFERENCES.completed,
        language: "ko",
      }),
    ).toEqual({
      title: "Oh My Pi",
      body: "빌드 고치기: 작업을 마쳤습니다.",
      silent: false,
      action: { kind: "session", sessionId: "s1" },
    });
  });

  it("uses the shell label for terminal sessions and Peacock when the session is unknown", () => {
    expect(
      sessionActivityNotice({
        event,
        session: { runtime: "herdr" },
        preference: DEFAULT_NOTIFICATION_PREFERENCES.completed,
        language: "ko",
      }).title,
    ).toBe("셸");
    setHostLanguage("en");
    expect(
      sessionActivityNotice({
        event,
        session: { runtime: "herdr" },
        preference: DEFAULT_NOTIFICATION_PREFERENCES.completed,
        language: "en",
      }).title,
    ).toBe("Shell");
    expect(
      sessionActivityNotice({
        event,
        preference: DEFAULT_NOTIFICATION_PREFERENCES.completed,
        language: "en",
      }).title,
    ).toBe("Peacock");
  });

  it("carries the sound and silent settings", () => {
    const quiet = sessionActivityNotice({
      event,
      preference: { enabled: true, sound: "none" },
      language: "ko",
    });
    expect(quiet.silent).toBe(true);
    expect(quiet.sound).toBeUndefined();
    const named = sessionActivityNotice({
      event,
      preference: { enabled: true, sound: "Glass" },
      language: "ko",
    });
    expect(named).toMatchObject({ silent: false, sound: "Glass" });
  });
});

describe("other notices", () => {
  it("links the app update notice to its release page", () => {
    expect(
      appUpdateNotice({ latestVersion: "1.2.3", releaseUrl: "https://github.com/Heyaaz/peacock/releases/tag/v1.2.3" }),
    ).toEqual({
      title: "Peacock 1.2.3",
      body: "새 버전이 나왔습니다. 눌러서 릴리스 페이지를 엽니다.",
      action: { kind: "url", url: "https://github.com/Heyaaz/peacock/releases/tag/v1.2.3" },
    });
  });

  it("opens the Inbox from watch notices in either shape", () => {
    expect(watchNotice("repo #1: CI")).toEqual({ title: "PR watch", body: "repo #1: CI", action: { kind: "inbox" } });
    expect(watchNotice({ title: "PR #1", subtitle: "repo", body: "새 리뷰" })).toEqual({
      title: "PR #1",
      subtitle: "repo",
      body: "새 리뷰",
      action: { kind: "inbox" },
    });
  });

  it("quotes the agent's reason in the browser help notice, flattened and bounded", () => {
    const notice = browserHelpNotice(`로그인\n해 주세요\t${"x".repeat(200)}`);
    expect(notice.action).toEqual({ kind: "browser" });
    expect(notice.title).toBe("에이전트가 브라우저에서 도움을 요청했습니다");
    const quoted = notice.body.split("\n")[1] ?? "";
    expect(quoted.startsWith('에이전트: "로그인 해 주세요 x')).toBe(true);
    expect([...quoted].length).toBeLessThan(120);
    expect(browserHelpNotice("  ").body).toBe("사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.");
  });
});

describe("sendNotice", () => {
  it("hands the notice to the native command and surfaces failures", async () => {
    const invokeNative = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("권한 없음"));
    await sendNotice({ title: "a", body: "b" }, invokeNative as never);
    expect(invokeNative).toHaveBeenCalledWith("native_notify_send", { request: { title: "a", body: "b" } });
    await expect(sendNotice({ title: "a", body: "b" }, invokeNative as never)).rejects.toThrow("권한 없음");
  });

  it("returns the identifier the native side issued so the notice can be withdrawn later", async () => {
    const invokeNative = vi.fn().mockResolvedValueOnce("peacock-notice:browser:7-1");
    await expect(sendNotice({ title: "a", body: "b" }, invokeNative as never)).resolves.toBe(
      "peacock-notice:browser:7-1",
    );
  });

  it("reports no identifier when the native side could not issue one", async () => {
    const invokeNative = vi
      .fn()
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(7);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await expect(sendNotice({ title: "a", body: "b" }, invokeNative as never)).resolves.toBeUndefined();
    }
  });
});
