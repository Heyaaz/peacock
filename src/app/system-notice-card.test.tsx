import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CompactionActivity, SystemNoticeActivity } from "../../shared/agent-contract";
import { CompactionCard, TranscriptItemView } from "./transcript";

function noticeItem(
  overrides: Partial<SystemNoticeActivity>,
): SystemNoticeActivity {
  return {
    id: "irc-incoming-1",
    kind: "system",
    sessionId: "session-1",
    title: "irc:incoming",
    content: "",
    createdAt: "now",
    ...overrides,
  };
}

function render(item: SystemNoticeActivity): string {
  return renderToStaticMarkup(
    createElement(TranscriptItemView, {
      item,
      onResolveTool: () => undefined,
      onReadArtifact: undefined,
    }),
  );
}

describe("runtime activity rows", () => {
  it("renders a hidden channel message as one line with the text on demand", () => {
    const payload = [
      "[IRC 16-TodoCardUI → you]",
      "TodoCardUI: my target list is shared/agent-contract.ts, src/app/transcript.tsx",
      "A real checklist needs a few lines of CSS.",
    ].join("\n");
    const markup = render(
      noticeItem({
        content: payload,
        sourceType: "irc:incoming",
        runtimeHidden: true,
      }),
    );

    expect(markup).toContain("system-card--runtime");
    expect(markup).toContain("irc:incoming");
    expect(markup).not.toContain("런타임 활동");
    expect(markup).toContain("[IRC 16-TodoCardUI → you]");
    expect(markup).toContain('title="[IRC 16-TodoCardUI → you]');
    const collapsed = /class="runtime-row-text"[^>]*>([^<]*)</u.exec(markup);
    expect(collapsed?.[1]).toBe("[IRC 16-TodoCardUI → you]");
    expect(markup).toContain("더 보기");
  });

  it("keeps a notice that is not channel traffic as a titled card without the label", () => {
    const markup = render(
      noticeItem({
        title: "Compaction",
        content: ["압축 완료", "둘", "셋", "넷"].join("\n"),
        sourceType: "compaction",
      }),
    );

    expect(markup).toContain("system-card");
    expect(markup).not.toContain("system-card--runtime");
    expect(markup).toContain("Compaction");
    expect(markup).not.toContain("런타임 활동");
    expect(markup).toContain("compaction");
    expect(markup).toContain("더 보기");
  });
});

describe("CompactionCard", () => {
  function compactionItem(overrides: Partial<CompactionActivity> = {}): CompactionActivity {
    return {
      id: "cmp-1",
      kind: "compaction",
      sessionId: "session-1",
      tokensBefore: 508_038,
      summary: "",
      createdAt: "now",
      ...overrides,
    };
  }

  it("renders a clean summary-free card without an empty toggle button", () => {
    const markup = renderToStaticMarkup(createElement(CompactionCard, { item: compactionItem() }));
    expect(markup).toContain("508,038");
    expect(markup).toContain("토큰에서 압축됨");
    expect(markup).toContain("이전 대화를 요약해 컨텍스트를 정리했습니다.");
    expect(markup).not.toContain("요약 펼치기");
  });

  it("shows a generic header label when tokensBefore is zero", () => {
    const markup = renderToStaticMarkup(
      createElement(CompactionCard, { item: compactionItem({ tokensBefore: 0 }) }),
    );
    expect(markup).toContain("대화 컨텍스트를 압축했습니다");
    expect(markup).not.toContain("0 토큰에서 압축됨");
  });

  it("keeps the expand toggle when a compaction summary is present", () => {
    const markup = renderToStaticMarkup(
      createElement(CompactionCard, { item: compactionItem({ summary: "핵심 요약" }) }),
    );
    expect(markup).toContain("요약 펼치기");
    expect(markup).toContain("핵심 요약");
  });
});
