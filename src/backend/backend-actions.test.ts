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

  it("leaves a view-only device only its own settings, whatever its backend could do", () => {
    const support = backendActionSupport({}, { viewOnly: true });
    expect(BACKEND_ACTIONS.filter((action) => support[action])).toEqual(["settings"]);
    // and settings still go when the backend names them
    const none = backendActionSupport({ unsupportedActions: new Set<BackendAction>(["settings"]) }, { viewOnly: true });
    expect(Object.values(none).some(Boolean)).toBe(false);
    expect(backendActionSupport({}, { viewOnly: false })).toEqual(backendActionSupport({}));
  });
});
