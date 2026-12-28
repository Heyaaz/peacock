import { describe, expect, it } from "vitest";

import { Osc7501Scanner, parseOsc7501Payload } from "./osc-7501";

const osc = (payload: string) => `\x1b]7501;${payload}\x1b\\`;
const trust = "state=blocked:app=codex:kind=permission:id=startup/trust";

describe("osc 7501", () => {
  it("reads the colon separated records codex writes", () => {
    expect(parseOsc7501Payload(trust)).toEqual({
      state: "needs_you",
      app: "codex",
      kind: "permission",
      id: "startup/trust",
    });
    expect(parseOsc7501Payload("state=blocked:app=codex:kind=question")).toEqual({
      state: "needs_you",
      app: "codex",
      kind: "question",
    });
    expect(parseOsc7501Payload("state=working:app=codex")).toEqual({ state: "working", app: "codex" });
    expect(parseOsc7501Payload("state=done:app=codex")).toEqual({ state: "done", app: "codex" });
    expect(parseOsc7501Payload("state=error:app=codex")).toEqual({ state: "error", app: "codex" });
    expect(parseOsc7501Payload("state=idle:app=codex")).toEqual({ state: "idle", app: "codex" });
  });

  it("keeps colons inside the message of the separator forms", () => {
    expect(parseOsc7501Payload("state=needs_you;msg=Run: npm test")).toEqual({
      state: "needs_you",
      msg: "Run: npm test",
    });
    expect(parseOsc7501Payload("state=working,app=omp")).toEqual({ state: "working", app: "omp" });
  });

  it("does not report idle when a startup dialog closes", () => {
    const scanner = new Osc7501Scanner();
    expect(scanner.feed(osc(trust)).map((report) => report.state)).toEqual(["needs_you"]);
    expect(scanner.feed(osc("state=clear:id=startup/trust")).map((report) => report.state)).toEqual(["working"]);
    expect(scanner.feed(osc("state=idle:app=codex")).map((report) => report.state)).toEqual(["idle"]);
  });

  it("holds the chat state back while a dialog is open", () => {
    const scanner = new Osc7501Scanner();
    scanner.feed(osc("state=idle:app=codex"));
    scanner.feed(osc("state=blocked:app=codex:kind=permission:id=startup/hooks"));
    expect(scanner.feed(osc("state=working:app=codex"))).toEqual([]);
    expect(scanner.feed(osc("state=clear:id=startup/hooks"))).toEqual([{ state: "working", app: "codex" }]);
  });

  it("drops dialogs and reports idle when codex clears the chat record", () => {
    const scanner = new Osc7501Scanner();
    scanner.feed(osc(trust));
    expect(scanner.feed(osc("state=clear"))).toEqual([{ state: "idle" }]);
    expect(scanner.feed(osc("state=working:app=codex"))).toEqual([{ state: "working", app: "codex" }]);
    expect(scanner.feed(osc("state=clear:id=startup/trust"))).toEqual([]);
  });

  it("reads a record split across chunks", () => {
    const scanner = new Osc7501Scanner();
    const record = osc("state=blocked:app=codex:kind=permission");
    expect(scanner.feed(record.slice(0, 9))).toEqual([]);
    expect(scanner.feed(record.slice(9)).map((report) => report.state)).toEqual(["needs_you"]);
  });
});
