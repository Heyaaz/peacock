import { describe, expect, it } from "vitest";
import { sessionAllowanceOf } from "./permission-options.js";

describe("sessionAllowanceOf", () => {
  it("covers the whole tool for a session allow with no grant", () => {
    expect(sessionAllowanceOf({ kind: "allow_session" }, "bash")).toEqual({ id: "tool:bash", scope: "tool", tool: "bash" });
  });

  it("names the folder of a folder grant", () => {
    expect(sessionAllowanceOf({ kind: "allow_session", grant: { scope: "folder", target: "src" } }, "edit")).toEqual({
      id: "folder:edit:src:",
      scope: "folder",
      tool: "edit",
      target: "src",
    });
  });

  it("tells a grant of the call's files from a grant of its other targets", () => {
    const files = sessionAllowanceOf({ kind: "allow_session", grant: { scope: "target", files: true } }, "edit");
    const other = sessionAllowanceOf({ kind: "allow_session", grant: { scope: "target" } }, "edit");
    expect(files).toMatchObject({ scope: "target", files: true });
    expect(other).toEqual({ id: "target:edit::", scope: "target", tool: "edit" });
    expect(files?.id).not.toBe(other?.id);
  });

  it("gives the same answer the same id, and another tool another one", () => {
    const grant = { scope: "folder", target: "src" } as const;
    expect(sessionAllowanceOf({ kind: "allow_session", grant }, "edit")?.id).toBe(
      sessionAllowanceOf({ kind: "allow_session", grant }, "edit")?.id,
    );
    expect(sessionAllowanceOf({ kind: "allow_session", grant }, "write")?.id).not.toBe(
      sessionAllowanceOf({ kind: "allow_session", grant }, "edit")?.id,
    );
  });

  it("lists nothing for an answer that is not a session allow", () => {
    for (const kind of ["allow_once", "allow_always", "reject_once", "reject_always"] as const)
      expect(sessionAllowanceOf({ kind, grant: { scope: "folder", target: "src" } }, "edit")).toBeUndefined();
  });
});
