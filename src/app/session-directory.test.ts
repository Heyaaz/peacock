import { describe, expect, it } from "vitest";
import { sessionBranch, sessionDirectoryLabel } from "./session-directory";

describe("session directory label", () => {
  it("names a folder inside the workspace by its relative path and one outside by its name", () => {
    expect(sessionDirectoryLabel("/pro/moa", "/pro/moa/app-297")).toBe("app-297");
    expect(sessionDirectoryLabel("/pro/moa/", "/pro/moa/app/lib")).toBe("app/lib");
    expect(sessionDirectoryLabel("/pro/moa", "/pro/moa-issues")).toBe("moa-issues");
  });
});

describe("session branch", () => {
  it("shows the branch where the agent works instead of the workspace's", () => {
    expect(sessionBranch({ currentDirectory: { path: "/pro/moa/app-297", branch: "feat/297" } }, "main")).toBe("feat/297");
    expect(sessionBranch({ currentDirectory: { path: "/tmp/plain" } }, "main")).toBeUndefined();
    expect(sessionBranch({}, "main")).toBe("main");
    expect(sessionBranch({ worktree: { sourceWorkspace: "/r", path: "/r-w", branch: "w", managed: true } }, "")).toBe("w");
  });
});
