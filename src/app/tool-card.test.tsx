import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { TranscriptItemView } from "./transcript";
import { AssistantNameContext } from "./assistant-name";

const tool = (status: string): TranscriptItem =>
  ({
    id: "call-1",
    sessionId: "session-1",
    kind: "tool",
    name: "bash",
    description: "bash",
    status,
    createdAt: "now",
  }) as unknown as TranscriptItem;

const noop = () => undefined;

function render(status: string): string {
  return renderToStaticMarkup(
    createElement(TranscriptItemView, {
      item: tool(status),
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never),
  );
}

describe("tool card status", () => {
  it("shows a queued call as waiting, with no spinner", () => {
    // Captured live from gjc/0.15.3: a tool call arrives `pending` and only reports
    // `in_progress` seconds later (7s in the run that was measured). Both used to
    // render as 작업 중 with a spinner, so a call that had not started looked like
    // work underway -- the spinner is the part that makes that claim.
    const markup = render("pending");
    expect(markup).toContain("대기 중");
    expect(markup).not.toContain("작업 중");
    expect(markup).not.toContain("mini-spinner");
  });

  it("keeps the executing status without a second progress spinner", () => {
    const markup = render("running");
    expect(markup).toContain("작업 중");
    expect(markup).not.toContain("mini-spinner");
  });

  it("shows a finished call as complete", () => {
    const markup = render("completed");
    expect(markup).toContain("완료");
    expect(markup).not.toContain("mini-spinner");
  });

  it("shows a refused call as declined, not as a failure, in its own tone", () => {
    const denied = render("denied");
    expect(denied).toContain("거절함");
    expect(denied).not.toContain("실패");
    expect(denied).toContain("tool-status--denied");
    expect(denied).not.toContain("tool-status--failed");
    const failed = render("failed");
    expect(failed).toContain("실패");
    expect(failed).toContain("tool-status--failed");
  });
});

describe("tool activity attribution", () => {
  it("names the agent running the call instead of the old Gajae brand", () => {
    const markup = renderToStaticMarkup(
      createElement(
        AssistantNameContext.Provider,
        { value: "Oh My Pi" },
        createElement(TranscriptItemView, {
          item: tool("running"),
          onResolveTool: noop,
          onReadArtifact: noop,
        } as never),
      ),
    );
    expect(markup).toContain("<strong>Oh My Pi</strong>");
    expect(markup).not.toContain("<strong>gajae</strong>");
  });
});

describe("tool card auto-deny hint", () => {
  function renderDenied(autoDenyHint: { message: string; onOpenSettings?: () => void } | undefined): string {
    return renderToStaticMarkup(
      createElement(TranscriptItemView, {
        item: tool("denied"),
        onResolveTool: noop,
        onReadArtifact: noop,
        autoDenyHint,
      } as never),
    );
  }

  it("shows the hint and an open-settings control when the hint is present", () => {
    const markup = renderDenied({
      message: "현재 권한 모드 때문에 자동 거부됨",
      onOpenSettings: noop,
    });
    expect(markup).toContain("tool-card-auto-deny");
    expect(markup).toContain("현재 권한 모드 때문에 자동 거부됨");
    expect(markup).toContain("설정 열기");
  });

  it("omits the hint entirely when none is given (e.g. always-allow mode)", () => {
    const markup = renderDenied(undefined);
    expect(markup).not.toContain("tool-card-auto-deny");
  });
});
