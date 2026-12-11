import { describe, expect, it } from "vitest";
import { TODO_REMINDER_MESSAGE } from "../../shared/todo-reminder";
import { flattenSessionTree } from "./controller";

type Tree = {
  entry: { type: string; id: string; message?: { role: string; content: string } };
  children?: Tree[];
};

function turn(id: string, role: "user" | "assistant", text: string): Tree {
  return { entry: { type: "message", id, message: { role, content: text } } };
}

describe("flattenSessionTree", () => {
  it("walks a conversation thousands of entries deep without overflowing the stack", () => {
    const depth = 30_000;
    let node: Tree | undefined;
    for (let index = depth - 1; index >= 0; index -= 1)
      node = { ...turn(`e${index}`, "user", `m${index}`), ...(node ? { children: [node] } : {}) };

    const rows = flattenSessionTree([node], `e${depth - 1}`);
    expect(rows).toHaveLength(depth);
    expect(rows[0]).toMatchObject({ id: "e0", role: "user", current: false });
    expect(rows.at(-1)).toMatchObject({ id: `e${depth - 1}`, current: true, onPath: true });
    expect(rows.every((row) => row.onPath)).toBe(true);
  });

  it("keeps the hidden leaf on the row it marks as current", () => {
    const root: Tree = {
      ...turn("u0", "user", "hi"),
      children: [{ entry: { type: "model_usage", id: "m1" } }],
    };
    const rows = flattenSessionTree([root], "m1");
    expect(rows).toEqual([expect.objectContaining({ id: "u0", current: true, leafId: "m1" })]);
  });

  it("puts the branch the chat is on first and indents the others under the fork", () => {
    const root: Tree = {
      ...turn("u0", "user", "hi"),
      children: [turn("a1", "assistant", "off path"), turn("a2", "assistant", "on path")],
    };
    const rows = flattenSessionTree([root], "a2");
    expect(rows.map((row) => [row.id, row.depth, row.onPath, row.current])).toEqual([
      ["u0", 0, true, false],
      ["a2", 0, true, true],
      ["a1", 1, false, false],
    ]);
  });

  it("leaves the app's todo reminder out: it is no request to branch from", () => {
    const root: Tree = {
      ...turn("u0", "user", "hi"),
      children: [{ ...turn("r1", "user", TODO_REMINDER_MESSAGE), children: [turn("a2", "assistant", "updated")] }],
    };
    const rows = flattenSessionTree([root], "a2");
    expect(rows.map((row) => [row.id, row.role])).toEqual([
      ["u0", "user"],
      ["a2", "assistant"],
    ]);
  });
});
