import { describe, expect, it } from "vitest";
import {
  BACKEND_ACTIONS,
  backendActionSupport,
  backendSupports,
  type BackendAction,
} from "./backend-actions";

describe("backend actions", () => {
  it("offers everything to a backend that names nothing, which is how the desktop stays as it was", () => {
    expect(Object.values(backendActionSupport({}))).toEqual(BACKEND_ACTIONS.map(() => true));
    expect(backendSupports({}, "createSession")).toBe(true);
  });

  it("leaves out exactly what a backend names", () => {
    const unsupported = new Set<BackendAction>(["renameSession", "gitWrite"]);
    const support = backendActionSupport({ unsupportedActions: unsupported });
    expect(BACKEND_ACTIONS.filter((action) => !support[action])).toEqual(["renameSession", "gitWrite"]);
    expect(backendSupports({ unsupportedActions: unsupported }, "gitWrite")).toBe(false);
    expect(backendSupports({ unsupportedActions: unsupported }, "forkSession")).toBe(true);
  });
});
