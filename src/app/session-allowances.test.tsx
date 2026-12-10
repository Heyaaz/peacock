/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionAllowance } from "../../shared/agent-contract";
import { setLanguageMode } from "../i18n";
import { describeAllowance } from "./session-allowance-words";
import { SessionAllowancesLine } from "./session-allowances";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const tool: SessionAllowance = { id: "tool:bash", scope: "tool", tool: "bash" };
const folder: SessionAllowance = { id: "folder:edit:src:", scope: "folder", tool: "edit", target: "src" };

function render(allowances: SessionAllowance[], onTurnOff?: () => void) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(createElement(SessionAllowancesLine, { allowances, onTurnOff })));
  return container;
}

describe("describeAllowance", () => {
  it("names the tool, the folder, or the files of a target grant", () => {
    expect(describeAllowance(tool)).toBe("Bash 도구 전체");
    expect(describeAllowance(folder)).toBe("폴더 src");
    expect(describeAllowance({ id: "a", scope: "target", tool: "edit", files: true })).toBe("파일 (Edit)");
    expect(describeAllowance({ id: "b", scope: "target", tool: "edit" })).toBe("같은 대상 (Edit)");
  });
});

describe("SessionAllowancesLine", () => {
  it("draws nothing when nothing was allowed", () => {
    expect(render([]).innerHTML).toBe("");
  });

  it("lists what was allowed in one line", () => {
    const container = render([folder, tool]);
    expect(container.querySelectorAll(".session-allowances")).toHaveLength(1);
    expect(container.querySelector(".session-allowances span")?.textContent).toBe("이 세션에서 허용됨: 폴더 src, Bash 도구 전체");
  });

  it("offers no way to turn it off where the runtime cannot take the grant back, and says why", () => {
    const container = render([tool]);
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector(".session-allowances")?.getAttribute("title")).toBe(
      "에이전트가 허용을 기억하고 있어 여기서는 끌 수 없습니다.",
    );
  });

  it("turns the allowances off where the runtime can", () => {
    const onTurnOff = vi.fn();
    const container = render([tool], onTurnOff);
    expect(container.querySelector(".session-allowances")?.getAttribute("title")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>("button.session-allowances-off")!.click());
    expect(onTurnOff).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button")?.textContent).toBe("끄기");
  });

  it("reads in English", () => {
    setLanguageMode("en");
    const container = render([folder, tool]);
    expect(container.querySelector(".session-allowances span")?.textContent).toBe(
      "Allowed in this session: Folder src, Every Bash call",
    );
  });
});
