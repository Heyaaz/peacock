import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { ConversationFindBar } from "./transcript";

const userMessage = (id: string, content: string): TranscriptItem => ({
  id,
  sessionId: "session-1",
  kind: "message",
  role: "user",
  content,
  createdAt: "now",
});

describe("ConversationFindBar", () => {
  it("renders an empty match count before anything is typed", () => {
    const markup = renderToStaticMarkup(
      createElement(ConversationFindBar, {
        items: [userMessage("m1", "hello world")],
        onClose: vi.fn(),
        onReveal: vi.fn(),
      }),
    );
    expect(markup).toContain("conversation-find-count");
    expect(markup).toContain("이 대화에서 찾기");
  });

  it("disables the prev/next controls while nothing has matched", () => {
    const markup = renderToStaticMarkup(
      createElement(ConversationFindBar, {
        items: [userMessage("m1", "hello world")],
        onClose: vi.fn(),
        onReveal: vi.fn(),
      }),
    );
    expect(markup).toContain("disabled=\"\"");
  });
});

