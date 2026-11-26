import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { TranscriptItemView } from "./transcript";

const noop = () => undefined;

function assistantMessage(content: string): TranscriptItem {
  return {
    id: "msg-1",
    sessionId: "session-1",
    kind: "message",
    role: "assistant",
    content,
    createdAt: "now",
  };
}

function render(content: string): string {
  return renderToStaticMarkup(
    createElement(TranscriptItemView, {
      item: assistantMessage(content),
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never),
  );
}

describe("fenced code block rendering", () => {
  it("renders complete markdown during streaming without parsing the unfinished tail", () => {
    const markup = renderToStaticMarkup(createElement(TranscriptItemView, {
      item: { ...assistantMessage("**done**\n\n**unfinished"), streaming: true },
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never));
    expect(markup).toContain("<strong>done</strong>");
    expect(markup).toContain("**unfinished");
    expect(markup).not.toContain("streaming-caret");
  });
  it("renders markdown in the uncommitted streaming tail", () => {
    const markup = renderToStaticMarkup(createElement(TranscriptItemView, {
      item: { ...assistantMessage("**done**\n\n**결론**입니다."), streaming: true },
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never));
    expect(markup).toContain("<strong>done</strong>");
    expect(markup).toContain("<strong>결론</strong>");
  });

  it("shows the fence's language and a copy control", () => {
    const markup = render("```ts\nconst x = 1;\n```");
    expect(markup).toContain("code-block-lang");
    expect(markup).toContain(">ts<");
    expect(markup).toContain("code-block-copy");
  });

  it("offers copying for a fence with no language", () => {
    const markup = render("```\nplain text\n```");
    expect(markup).toContain(">text<");
    expect(markup).toContain("code-block-copy");
    expect(markup).toContain("plain text");
  });

  it("leaves inline code untouched", () => {
    const markup = render("some `inline code` here");
    expect(markup).not.toContain("code-block");
    expect(markup).toContain("inline code");
  });
});

describe("strikethrough rendering", () => {
  it("keeps single-tilde ranges as literal text", () => {
    const markup = render("가입은 매일 10~11시에 시간당 80~90명씩 몰렸어요.");
    expect(markup).not.toContain("<del>");
    expect(markup).toContain("10~11시에 시간당 80~90명씩");
  });

  it("still renders double-tilde strikethrough", () => {
    const markup = render("~~취소된 문장~~");
    expect(markup).toContain("<del>취소된 문장</del>");
  });
});
