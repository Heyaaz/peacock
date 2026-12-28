import { afterEach, describe, expect, it } from "vitest";
import { delegationCleanupConfirmation, setHostLanguage } from "./native-host-text";

describe("delegation cleanup confirmation", () => {
  afterEach(() => setHostLanguage("ko"));

  it("says that ignored files go with a worktree, and only then", () => {
    expect(delegationCleanupConfirmation({ sessions: 2, worktrees: 1, kept: 1 }).detail.split("\n")).toEqual([
      "워커 세션 2개를 삭제합니다",
      "워커 worktree 1개를 삭제합니다",
      "Git이 무시하는 파일(.env, 빌드 결과 등)도 worktree와 함께 지워집니다",
      "확인이 필요한 워커 1개는 남겨 둡니다",
    ]);
    expect(delegationCleanupConfirmation({ sessions: 2, worktrees: 0, kept: 0 }).detail).toBe("워커 세션 2개를 삭제합니다");
    setHostLanguage("en");
    expect(delegationCleanupConfirmation({ sessions: 1, worktrees: 1, kept: 0 }).detail).toContain("Files Git ignores");
  });
});
