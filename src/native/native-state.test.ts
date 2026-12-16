import { describe, expect, it } from "vitest";
import { parseNativeEvent, parseNativeEvents, parseNativeSession } from "./native-state";

describe("native event parsing", () => {
  it("parses frame, stderr, and exit events", () => {
    expect(parseNativeEvent({ kind: "frame", sessionId: "n1", frame: { type: "ready" } })).toEqual({
      kind: "frame",
      sessionId: "n1",
      frame: { type: "ready" },
    });
    expect(parseNativeEvent({ kind: "stderr", sessionId: "n1", text: "oops" })).toEqual({
      kind: "stderr",
      sessionId: "n1",
      text: "oops",
    });
    expect(parseNativeEvent({ kind: "exited", sessionId: "n1", code: null })).toEqual({
      kind: "exited",
      sessionId: "n1",
      code: null,
    });
    expect(
      parseNativeEvents({
        kind: "frames",
        sessionId: "n1",
        frames: [{ type: "message_update", id: 1 }, { type: "message_update", id: 2 }],
      }),
    ).toEqual([
      { kind: "frame", sessionId: "n1", frame: { type: "message_update", id: 1 } },
      { kind: "frame", sessionId: "n1", frame: { type: "message_update", id: 2 } },
    ]);
  });

  it("drops malformed events", () => {
    expect(parseNativeEvent(null)).toBeNull();
    expect(parseNativeEvent({ kind: "frame" })).toBeNull();
    expect(parseNativeEvent({ kind: "stderr", sessionId: "n1", text: 3 })).toBeNull();
    expect(parseNativeEvent({ kind: "unknown", sessionId: "n1" })).toBeNull();
  });

  it("parses native sessions and model names", () => {
    expect(parseNativeSession({ id: "n1", cwd: "/work", model: "provider/model" })).toEqual({
      id: "n1",
      cwd: "/work",
      model: "provider/model",
    });
    expect(parseNativeSession({ id: "n2", model: { name: "provider/name" } })).toEqual({
      id: "n2",
      cwd: "",
      model: "provider/name",
    });
    expect(parseNativeSession({ id: "n3", model: { id: "provider/id" } })).toEqual({
      id: "n3",
      cwd: "",
      model: "provider/id",
    });
    expect(parseNativeSession({ id: 3 })).toBeNull();
  });
});
