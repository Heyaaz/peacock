/**
 * @vitest-environment happy-dom
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PendingRequest } from "../composer-utils";
import { QueueList } from "./composer-queue-list";

function entry(overrides: Partial<PendingRequest>): PendingRequest {
  return {
    id: "queued-1",
    text: "check the build",
    mode: "followUp",
    label: "Queued",
    images: [],
    files: [],
    ...overrides,
  };
}

const noop = () => undefined;

describe("QueueList restored attachments", () => {
  it("names the attachments a restored queue could not bring back", () => {
    const markup = renderToStaticMarkup(createElement(QueueList, {
      queue: [entry({ blocked: true, missingAttachments: ["notes.txt", "screenshot.png"] })],
      readOnly: false,
      onMove: noop,
      onPull: noop,
      onDiscard: noop,
      onSendNow: async () => undefined,
    }));
    expect(markup).toContain("첨부 필요");
    expect(markup).toContain("notes.txt");
    expect(markup).toContain("screenshot.png");
  });
});
