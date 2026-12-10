/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepeatedCallChip } from "./repeated-call-chip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

async function mount(element: ReturnType<typeof createElement>): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  return host;
}

const repeat = { tool: "Bash", count: 4, summary: "Run the tests", polling: false };

describe("RepeatedCallChip", () => {
  it("says the agent repeats itself and offers to stop it or steer it", async () => {
    const onStop = vi.fn();
    const onSteer = vi.fn();
    const node = await mount(createElement(RepeatedCallChip, { repeat, onStop, onSteer }));
    const chip = node.querySelector(".repeat-call-chip")!;
    expect(chip.getAttribute("role")).toBe("status");
    expect(chip.getAttribute("title")).toBe("Bash: Run the tests");
    expect(chip.querySelector(".repeat-call-chip-text")?.textContent).toBe("같은 호출을 반복 중");
    expect(chip.querySelector(".repeat-call-chip-meta")?.textContent).toBe("Bash 4회 연속");
    const buttons = [...chip.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["중단", "방향 알려주기"]);
    await act(async () => buttons[0]!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSteer).not.toHaveBeenCalled();
    await act(async () => buttons[1]!.click());
    expect(onSteer).toHaveBeenCalledTimes(1);
  });

  it("leaves out the action a session cannot honor", async () => {
    const node = await mount(createElement(RepeatedCallChip, { repeat, onSteer: () => undefined }));
    expect([...node.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["방향 알려주기"]);
    await act(async () => root!.render(createElement(RepeatedCallChip, { repeat })));
    expect(node.querySelectorAll("button")).toHaveLength(0);
    expect(node.querySelector(".repeat-call-chip-text")).not.toBeNull();
  });
});
