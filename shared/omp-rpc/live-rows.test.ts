import { describe, expect, it } from "vitest";
import { MessageDeliveryTracker } from "../../src/message-delivery";
import { OmpLiveRows } from "./live-rows";

const skillMessage = (attribution: "user" | "agent") => ({
  role: "custom",
  customType: "skill-prompt",
  display: true,
  attribution,
  content: "[IMPORTANT: User invoked the \"lanes\" skill]\n# Lanes",
  details: { name: "lanes", args: "fix it", prompt: "/skill:lanes fix it" },
});

describe("OmpLiveRows skill prompts", () => {
  it("shows a user skill invocation as the sent request and a named skill card once", () => {
    const rows = new OmpLiveRows("s");
    rows.apply({ type: "message_start", messageId: "m1", message: skillMessage("user") });
    rows.apply({ type: "message_end", messageId: "m1", message: skillMessage("user") });
    const items = rows.items();
    expect(items.map((item) => item.kind)).toEqual(["message", "system"]);
    expect(items[0]).toMatchObject({ role: "user", content: "/skill:lanes fix it" });
    expect(items[1]).toMatchObject({ sourceType: "skill-prompt", skillName: "lanes" });
  });

  it("does not invent a user request for an agent-loaded skill", () => {
    const rows = new OmpLiveRows("s");
    rows.apply({ type: "message_end", messageId: "m1", message: skillMessage("agent") });
    expect(rows.items().map((item) => item.kind)).toEqual(["system"]);
  });

  it("lets the delivery tracker confirm a sent skill command from the live row", () => {
    const delivered: string[] = [];
    const tracker = new MessageDeliveryTracker({ onDelivered: ({ input }) => delivered.push(input.text) });
    tracker.submit("s", { text: "/skill:lanes fix it", images: [], files: [] }, [], 0);
    const rows = new OmpLiveRows("s");
    rows.apply({ type: "message_start", messageId: "m1", message: skillMessage("user") });
    tracker.observeUserEvent("s", rows.items()[0]!, 1);
    expect(delivered).toEqual(["/skill:lanes fix it"]);
    expect(tracker.snapshot("s")).toEqual([]);
  });
});
