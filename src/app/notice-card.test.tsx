import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { TranscriptItemView } from "./transcript";

const noop = () => undefined;
afterEach(() => setLanguageMode("ko"));

function noticeItem(id: string, title: string, content = "network timeout"): TranscriptItem {
  return {
    id,
    sessionId: "session-1",
    kind: "notice",
    title,
    content,
    tone: "warning",
    createdAt: "now",
  };
}

function render(item: TranscriptItem, onRetryLastRequest?: (sessionId: string) => void): string {
  return renderToStaticMarkup(
    createElement(TranscriptItemView, {
      item,
      onResolveTool: noop,
      onReadArtifact: noop,
      onRetryLastRequest,
    } as never),
  );
}

describe("run-failure notice retry button", () => {
  it("shows a retry button for a gjc-error- run-failure notice when a handler is given", () => {
    const markup = render(noticeItem("gjc-error-1", "GJC run failed"), vi.fn());
    expect(markup).toContain("notice-card-retry");
    expect(markup).toContain("다시 시도");
  });

  it("omits the retry button when no handler is given", () => {
    const markup = render(noticeItem("gjc-error-1", "GJC run failed"), undefined);
    expect(markup).not.toContain("notice-card-retry");
  });

  it("omits the retry button on a notice that is not a run failure (e.g. cancelled)", () => {
    const markup = render(noticeItem("gjc-cancelled-1", "작업 취소됨"), vi.fn());
    expect(markup).not.toContain("notice-card-retry");
  });

  it("renders the recap's markdown inside a titleless notice", () => {
    const markup = render({
      id: "recap-1",
      sessionId: "session-1",
      kind: "notice",
      title: "",
      content: "- **finished** the review\n- next: *ship* it",
      tone: "neutral",
      hideTitle: true,
      createdAt: "now",
    });
    expect(markup).toContain("notice-card--untitled");
    expect(markup).toContain("notice-card-markdown");
    expect(markup).toContain("<strong>finished</strong>");
    expect(markup).toContain("<em>ship</em>");
    expect(markup).toContain("<li>");
  });

  it("renders a Korean notice title and body in the window's language", () => {
    setLanguageMode("en");
    const markup = render(
      noticeItem("omp-cancelled-1", "작업 취소됨", "진행 중인 작업이 취소되어 종료됐습니다."),
    );
    expect(markup).toContain("Job canceled");
    expect(markup).toContain("The ongoing operation was canceled and ended.");
    expect(markup).not.toContain("작업 취소됨");
  });
});
