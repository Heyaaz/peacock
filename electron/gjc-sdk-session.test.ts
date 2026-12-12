import { describe, expect, it } from "vitest";
import { sessionInfoToAgentSession } from "./gjc-sdk-session.js";

describe("sessionInfoToAgentSession", () => {
  it("marks a discovered GJC session with its agent kind", () => {
    const row = sessionInfoToAgentSession({
      sessionId: "s1",
      title: "Title",
      cwd: "/repo",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(row).toMatchObject({ runtime: "gjc", agentKind: "gjc" });
  });
});
