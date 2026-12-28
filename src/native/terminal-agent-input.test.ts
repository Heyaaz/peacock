import { describe, expect, it } from "vitest";
import { TerminalInputLedger, parseTerminalRow, promptDigest, promptDigests } from "./terminal-agent-input";

const row = (seq: number, submitSeq = 0, submitAgeMs?: number, generation = 1) => ({
  generation,
  running: true,
  input: { seq, submitSeq, ...(submitAgeMs !== undefined ? { submitAgeMs } : {}), ...(submitSeq > 0 ? { submitHash: "sent" } : {}) },
});

describe("TerminalInputLedger", () => {
  it("is empty only for an untouched terminal or right after a confirmed submit", () => {
    const ledger = new TerminalInputLedger();
    expect(ledger.state("a", row(0))).toBe("empty");
    expect(ledger.state("a", row(3))).toBe("unknown");
    ledger.confirm("a", row(3, 3, 100), { typed: "sent" });
    expect(ledger.state("a", row(3, 3, 100))).toBe("empty");
    expect(ledger.state("a", row(4, 3, 900))).toBe("draft");
  });

  it("keeps the text typed after the submit that the hook confirmed", () => {
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", row(7, 5, 40), { typed: "sent" });
    expect(ledger.state("a", row(7, 5, 40))).toBe("draft");
  });

  it("takes a matching prompt however long it waited, but not for another process", () => {
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", row(3, 3, 60_000), { typed: "sent" });
    expect(ledger.state("a", row(3, 3, 60_000))).toBe("empty");
    expect(ledger.state("a", row(3, 3, 10, 2))).toBe("unknown");
  });

  const sent = (seq: number, extra: Record<string, unknown> = {}) => ({
    generation: 1,
    running: true,
    input: { seq, submitSeq: seq, submitAgeMs: 60_000, typed: 0, submitHash: "h", submitSame: [seq], ...extra },
  });
  const h = { typed: "h" };

  it("waits until every Enter that sent the same text has been answered", () => {
    const ledger = new TerminalInputLedger();
    const twice = sent(5, { submitSame: [3, 5] });
    ledger.confirm("a", twice, h);
    expect(ledger.state("a", twice)).toBe("unknown");
    ledger.confirm("a", twice, h);
    expect(ledger.state("a", twice)).toBe("empty");
    const again = sent(9, { submitSame: [3, 5, 9] });
    ledger.confirm("a", again, h);
    expect(ledger.state("a", again)).toBe("empty");

    const other = new TerminalInputLedger();
    other.confirm("a", sent(7, { submitHash: "other" }), h);
    other.confirm("a", sent(9, { submitSame: [5, 9] }), h);
    expect(other.state("a", sent(9, { submitSame: [5, 9] }))).toBe("empty");
  });

  it("keeps the short limit after an Enter whose text the terminal could not follow", () => {
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", sent(5, { blindSeq: 3 }), h);
    expect(ledger.state("a", sent(5, { blindSeq: 3 }))).toBe("unknown");
    ledger.confirm("a", sent(5, { blindSeq: 3, submitAgeMs: 100 }), h);
    expect(ledger.state("a", sent(5, { blindSeq: 3 }))).toBe("empty");
  });

  it("takes a stashed draft to be back in the box after the first submit that follows it", () => {
    const ledger = new TerminalInputLedger();
    const first = sent(5, { stashSeq: 3 });
    ledger.confirm("a", first, h);
    expect(ledger.state("a", first)).toBe("draft");
    ledger.confirm("a", first, h);
    expect(ledger.state("a", first)).toBe("draft");
    const second = sent(8, { stashSeq: 3 });
    ledger.confirm("a", second, h);
    expect(ledger.state("a", second)).toBe("empty");
  });

  it("accepts the unwrapped text only for a submit that held a paste", () => {
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", sent(5), { typed: "w", unwrapped: "h" });
    expect(ledger.state("a", sent(5))).toBe("unknown");
    ledger.confirm("a", sent(5, { submitPasted: true }), { typed: "w", unwrapped: "h" });
    expect(ledger.state("a", sent(5, { submitPasted: true }))).toBe("empty");
  });

  it("opens only the exact wrapper Claude puts around a paste", async () => {
    const block = (id: string, body: string, close = id) => `<pasted_content id="${id}">\n${body}\n</pasted_content id="${close}">`;
    const alone = `\n\n${block("0a1f", "one\ntwo")}\n`;
    await expect(promptDigests(alone)).resolves.toEqual({ typed: await promptDigest(alone), unwrapped: await promptDigest("one\ntwo") });
    await expect(promptDigests(alone.trim())).resolves.toMatchObject({ unwrapped: await promptDigest("one\ntwo") });
    await expect(promptDigests(`fix \n\n${block("0a1f", "A")}\n\n\nthen\n\n${block("ffff", "B")}\n`)).resolves.toMatchObject({
      unwrapped: await promptDigest("fix A\n\nthenB"),
    });
    for (const odd of [
      `fix\n${block("0a1f", "A")}\n`,
      `\n\n${block("0a1f", "A", "0a1e")}\n`,
      `\n\n${block("nope", "A")}\n`,
      `\n\n${block("0a1f", "A")}tail`,
      `\n\n${block("0a1f", 'a <pasted_content id="1111"> b')}\n`,
      "plain text",
    ])
      expect((await promptDigests(odd)).unwrapped).toBeUndefined();
  });

  it("confirms an Enter only for the prompt that Enter submitted", () => {
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", row(3, 3, 10), { typed: "another" });
    ledger.confirm("a", row(3, 3, 10), undefined);
    ledger.confirm("a", { generation: 1, running: true, input: { seq: 3, submitSeq: 3, submitAgeMs: 10 } }, { typed: "sent" });
    expect(ledger.state("a", row(3, 3, 10))).toBe("unknown");
    ledger.confirm("a", row(3, 3, 10), { typed: "sent" });
    expect(ledger.state("a", row(3, 3, 10))).toBe("empty");
  });

  it("follows a terminal host that started counting again", () => {
    const counted = (seq: number, submitSeq: number, submitHash: string) => ({
      generation: 1,
      running: true,
      input: { seq, submitSeq, submitAgeMs: 10, typed: 0, submitHash },
    });
    const ledger = new TerminalInputLedger();
    ledger.confirm("a", counted(50, 50, "old"), { typed: "old" });
    expect(ledger.state("a", counted(50, 50, "other"))).not.toBe("empty");
    expect(ledger.state("a", counted(50, 47, "old"))).not.toBe("empty");
    ledger.confirm("a", counted(3, 3, "new"), { typed: "new" });
    expect(ledger.state("a", counted(3, 3, "new"))).toBe("empty");
  });

  it("hashes a prompt the way the terminal host hashes what it submitted", async () => {
    await expect(promptDigest("  fix the 한글\r\nbug\n")).resolves.toBe("aba15ee17edb62020b395e3caa30e97d1aef557ef5995f7162d21701cd6f59b5");
    await expect(promptDigest("fix the 한글\nbug")).resolves.toBe("aba15ee17edb62020b395e3caa30e97d1aef557ef5995f7162d21701cd6f59b5");
    expect(parseTerminalRow([{ id: "a", generation: 1, running: true, input: { seq: 1, submitSeq: 1, submitHash: "aba15ee17edb62020b395e3caa30e97d1aef557ef5995f7162d21701cd6f59b5" } }], "a")?.input).toEqual({
      seq: 1,
      submitSeq: 1,
      submitHash: "aba15ee17edb62020b395e3caa30e97d1aef557ef5995f7162d21701cd6f59b5",
    });
  });

  it("answers unknown without a running terminal that counts its input", () => {
    const ledger = new TerminalInputLedger();
    expect(ledger.state("a", undefined)).toBe("unknown");
    expect(ledger.state("a", { generation: 1, running: true })).toBe("unknown");
    expect(ledger.state("a", { ...row(0), running: false })).toBe("unknown");
  });

  it("is empty again once everything typed after a confirmed submit is deleted", () => {
    const counted = (seq: number, submitSeq: number, typed?: number, submitAgeMs = 10) => ({
      generation: 1,
      running: true,
      input: { seq, submitSeq, submitAgeMs, submitHash: "sent", ...(typed !== undefined ? { typed } : {}) },
    });
    const ledger = new TerminalInputLedger();
    expect(ledger.state("a", counted(4, 0, 0))).toBe("empty");
    expect(ledger.state("a", counted(2, 0, 2))).toBe("draft");
    expect(ledger.state("a", counted(2, 0))).toBe("unknown");
    expect(ledger.state("a", counted(4, 2, 0))).toBe("unknown");
    ledger.confirm("a", counted(3, 3, 0), { typed: "sent" });
    expect(ledger.state("a", counted(7, 3, 2))).toBe("draft");
    expect(ledger.state("a", counted(9, 3, 0))).toBe("empty");
    expect(ledger.state("a", counted(9, 3))).toBe("draft");
    expect(ledger.state("a", counted(12, 11, 0))).toBe("draft");
    expect(ledger.state("a", { ...counted(9, 3, 0), generation: 2 })).toBe("unknown");
    expect(parseTerminalRow([{ id: "a", generation: 1, running: true, input: { seq: 9, submitSeq: 3, typed: 0 } }], "a")?.input).toEqual({
      seq: 9,
      submitSeq: 3,
      typed: 0,
    });
  });

  it("reads a row of the terminal list", () => {
    expect(
      parseTerminalRow(
        [
          { id: "b", running: false },
          { id: "a", generation: 4, running: true, input: { seq: 2, submitSeq: 2, submitAgeMs: 5 } },
        ],
        "a",
      ),
    ).toEqual({ generation: 4, running: true, input: { seq: 2, submitSeq: 2, submitAgeMs: 5 } });
    expect(parseTerminalRow([{ id: "a", generation: 1, running: false, exitCode: 2 }], "a")).toEqual({
      generation: 1,
      running: false,
      exitCode: 2,
    });
    expect(parseTerminalRow([{ id: "a", generation: 1, running: true, input: { seq: "1" } }], "a")).toEqual({
      generation: 1,
      running: true,
    });
    expect(parseTerminalRow("nope", "a")).toBeUndefined();
  });
});
