import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = ["shell.tsx", "use-session-sync.ts", "use-inbox.ts", "use-live-subagents.ts"]
  .map((file) => readFileSync(path.join(import.meta.dirname, file), "utf8"))
  .join("\n");

function intervalBodies(text: string): string[] {
  const bodies: string[] = [];
  const marker = "setInterval(";
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
    let depth = 0;
    let end = at + marker.length - 1;
    for (; end < text.length; end += 1) {
      if (text[end] === "(") depth += 1;
      else if (text[end] === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    bodies.push(text.slice(at, end + 1));
  }
  return bodies;
}

describe("shell polling while the window is hidden", () => {
  it("gates every backend poll on the window being visible", () => {
    const bodies = intervalBodies(source);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) expect(body).toContain("document.hidden");
  });

  it("catches up when the window comes back", () => {
    const listeners = source.match(
      /document\.addEventListener\("visibilitychange"/gu,
    );
    const removals = source.match(
      /document\.removeEventListener\("visibilitychange"/gu,
    );
    expect(listeners?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(source).toContain("if (!document.hidden) refreshVisibleState();");
    expect(removals?.length ?? 0).toBe(listeners?.length ?? 0);
  });
});
