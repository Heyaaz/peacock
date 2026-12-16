import { describe, expect, it } from "vitest";
import { InputHandler } from "../../../node_modules/@wterm/dom/dist/input.js";

interface WheelHandler {
  handleMouse(event: object, kind: "wheel"): void;
  wheelRemainder?: { x?: number; y?: number };
}

function wheelHandler({ tracking = 1002, scrollTop = 500 } = {}) {
  const sent: string[] = [];
  let prevented = 0;
  const rect = { left: 0, top: 0, width: 800, height: 450 };
  const fields = {
    element: {
      clientWidth: 800,
      clientHeight: 450,
      scrollHeight: 950,
      scrollTop,
      ownerDocument: { defaultView: {} },
      querySelector: () => ({ getBoundingClientRect: () => rect }),
      getBoundingClientRect: () => rect,
    },
    onData: (data: string) => sent.push(data),
    getBridge: () => ({
      mouseTracking: () => tracking,
      mouseEncoding: () => "sgr",
      getCols: () => 100,
      getRows: () => 30,
    }),
    getCellSize: () => ({ charWidth: 8, rowHeight: 15 }),
  };
  const handler = Object.assign(Object.create(InputHandler.prototype), fields) as WheelHandler;
  const wheel = (deltaY: number, deltaMode = 0, deltaX = 0) => {
    handler.handleMouse(
      {
        deltaX,
        deltaY,
        deltaMode,
        clientX: 50,
        clientY: 25,
        preventDefault: () => {
          prevented += 1;
        },
      },
      "wheel",
    );
  };
  return { handler, sent, wheel, prevented: () => prevented };
}

describe("WTerm wheel reporting", () => {
  it("accumulates pixel deltas instead of reporting every tiny trackpad event", () => {
    const { wheel, sent } = wheelHandler();
    for (let index = 0; index < 14; index += 1) wheel(-1);
    expect(sent).toEqual([]);
    wheel(-1);
    expect(sent).toEqual(["\u001b[<64;7;2M"]);
  });

  it("reports one row for a row-sized pixel delta", () => {
    const { wheel, sent } = wheelHandler();
    wheel(-15);
    expect(sent).toHaveLength(1);
  });

  it("reports every line for line-mode wheel input", () => {
    const { wheel, sent } = wheelHandler();
    wheel(-3, 1);
    expect(sent).toHaveLength(3);
  });

  it("leaves native scrollback scrolling alone", () => {
    const { wheel, sent, prevented } = wheelHandler({ scrollTop: 100 });
    wheel(-1);
    expect(sent).toEqual([]);
    expect(prevented()).toBe(0);
  });
});