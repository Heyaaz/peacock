import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolActivity, TranscriptItem } from "./agent-contract.js";
import {
  buildHandoffPrompt,
  canHandoffFrom,
  handoffRuntimeFor,
  handoffTargetKinds,
  hasHandoffConversation,
} from "./provider-handoff.js";

function message(
  id: string,
  role: "user" | "assistant",
  content: string,
): ChatMessage {
  return {
    id,
    kind: "message",
    sessionId: "source",
    role,
    content,
    createdAt: "2026-12-05T00:00:00.000Z",
  };
}

function tool(id: string, targetPath: string): ToolActivity {
  return {
    id,
    kind: "tool",
    sessionId: "source",
    name: "Edit",
    description: "edit a file",
    status: "completed",
    createdAt: "2026-12-05T00:00:00.000Z",
    targetPath,
    output: "a very long tool body that must not be carried over",
  };
}

const source = {
  id: "source-1",
  title: "정리 작업",
  workspace: "/work/project",
  runtime: "gjc" as const,
  agentKind: "gjc" as const,
};

describe("handoff targets", () => {
  it("offers chat agents and the Claude and Codex terminals, never the source", () => {
    expect(handoffTargetKinds("claude")).toEqual(["omp", "codex", "antigravity", "gjc"]);
    expect(handoffTargetKinds("omp")).toEqual(["claude", "codex", "antigravity", "gjc"]);
    expect(handoffTargetKinds("gjc")).toEqual(["claude", "omp", "codex", "antigravity"]);
    expect(handoffTargetKinds("codex")).not.toContain("codex");
  });

  it("maps each target to the runtime that owns it", () => {
    expect(handoffRuntimeFor("omp")).toBe("omp-rpc");
    expect(handoffRuntimeFor("antigravity")).toBe("antigravity-acp");
    expect(handoffRuntimeFor("gjc")).toBe("gjc");
    expect(handoffRuntimeFor("claude")).toBe("herdr");
    expect(handoffRuntimeFor("codex")).toBe("herdr");
    expect(() => handoffRuntimeFor("shell")).toThrow();
  });

  it("knows which sessions have a conversation to hand over", () => {
    expect(canHandoffFrom({ runtime: "gjc" })).toBe(true);
    expect(canHandoffFrom({ runtime: "omp-rpc" })).toBe(true);
    expect(canHandoffFrom({ runtime: "antigravity-acp" })).toBe(true);
    expect(canHandoffFrom({ runtime: "herdr", agentKind: "claude" })).toBe(true);
    expect(canHandoffFrom({ runtime: "herdr", agentKind: "codex" })).toBe(true);
    expect(canHandoffFrom({ runtime: "herdr", agentKind: "shell" })).toBe(false);
  });
});

describe("buildHandoffPrompt", () => {
  const items: TranscriptItem[] = [
    message("m1", "user", "결제 모듈의 재시도를 고쳐 주세요."),
    {
      id: "t1",
      kind: "thought",
      sessionId: "source",
      content: "숨은 추론",
      createdAt: "2026-12-05T00:00:00.000Z",
      streaming: false,
    },
    tool("tool-1", "src/payments/retry.ts"),
    message("m2", "assistant", "재시도 횟수를 설정으로 뺐습니다."),
    message("m3", "user", "테스트도 추가해 주세요."),
    message("m4", "assistant", "테스트를 추가했습니다."),
  ];

  it("carries the source, target, original request, recent exchange and touched files", () => {
    const prompt = buildHandoffPrompt(source, items, "Oh My Pi");
    expect(prompt).toContain("이전 세션: 정리 작업 (source-1)");
    expect(prompt).toContain("이어받는 에이전트: Oh My Pi");
    expect(prompt).toContain("작업 폴더: /work/project");
    expect(prompt).toContain("결제 모듈의 재시도를 고쳐 주세요.");
    expect(prompt).toContain("테스트를 추가했습니다.");
    expect(prompt).toContain("- src/payments/retry.ts");
    expect(prompt).toContain("## 지시");
    expect(prompt).not.toContain("숨은 추론");
    expect(prompt).not.toContain("very long tool body");
  });

  it("does not repeat the original request in the recent exchange", () => {
    const prompt = buildHandoffPrompt(source, items, "GJC");
    expect(prompt.match(/결제 모듈의 재시도를 고쳐 주세요\./gu)).toHaveLength(1);
  });

  it("stays inside both budgets and keeps the newest message", () => {
    const many: TranscriptItem[] = Array.from({ length: 40 }, (_, index) =>
      message(
        `m${index}`,
        index % 2 === 0 ? "user" : "assistant",
        `메시지 ${index} `.repeat(1_500),
      ),
    );
    const prompt = buildHandoffPrompt(source, many, "Antigravity");
    expect(prompt.length).toBeLessThanOrEqual(32_000);
    expect(new TextEncoder().encode(prompt).length).toBeLessThanOrEqual(64_000);
    expect(prompt).toContain("메시지 39");
  });

  it("still returns the instruction when there is no conversation", () => {
    expect(hasHandoffConversation(items)).toBe(true);
    expect(hasHandoffConversation([tool("t", "a.ts")])).toBe(false);
    const prompt = buildHandoffPrompt(source, [], "GJC");
    expect(prompt).toContain("## 지시");
    expect(prompt).not.toContain("## 최근 대화");
  });
});
