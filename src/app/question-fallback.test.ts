import { describe, expect, it } from "vitest";
import type { QuestionActivity } from "../backend/types";
import { questionFallbackSubmission, questionFallbackView } from "./question-fallback";

function question(overrides: Partial<QuestionActivity> = {}): QuestionActivity {
  return {
    id: "g1",
    kind: "question",
    sessionId: "s1",
    question: "Ship it?",
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
    multi: false,
    status: "pending",
    createdAt: "now",
    answerable: true,
    tag: "pending",
    expectedSessionId: "s1",
    ...overrides,
  };
}

function cliQuestion(
  cli: Partial<NonNullable<QuestionActivity["cli"]>>,
  overrides: Partial<QuestionActivity> = {},
): QuestionActivity {
  return question({
    id: "cli-ask:q1",
    cli: {
      requestId: "req-1",
      interaction: "selector",
      selectedOptions: [],
      controls: [],
      ...cli,
    },
    ...overrides,
  });
}

describe("questionFallbackView", () => {
  it("offers the choices and a free-text field of a workflow gate", () => {
    expect(questionFallbackView(question())).toEqual({
      question: "Ship it?",
      open: true,
      options: ["Yes", "No"],
      text: true,
      controls: [],
    });
  });

  it("offers only free text for a gate that takes several choices at once", () => {
    expect(questionFallbackView(question({ multi: true }))).toMatchObject({ options: [], text: true });
  });

  it("offers nothing once the question is not waiting on an answer", () => {
    for (const overrides of [{ status: "answered" as const }, { answerable: false }, { status: "cancelled" as const }]) {
      expect(questionFallbackView(question(overrides))).toEqual({
        question: "Ship it?",
        open: false,
        options: [],
        text: false,
        controls: [],
      });
    }
    // A rejected answer leaves the question open for another try.
    expect(questionFallbackView(question({ status: "rejected" })).open).toBe(true);
  });

  it("reads past fields of the wrong shape", () => {
    const view = questionFallbackView(
      question({ question: 42 as never, options: [{ label: "Yes" }, null, { label: 7 }, {}, { label: "" }] as never }),
    );
    expect(view).toMatchObject({ question: "", options: ["Yes"], text: true });
    expect(questionFallbackView(question({ options: null as never })).options).toEqual([]);
    expect(questionFallbackView(question({ options: {} as never })).options).toEqual([]);
  });

  it("offers a CLI selector's options and controls, and an editor's text field", () => {
    const controls = [
      { id: "skip", label: "Skip", enabled: true },
      { id: "wait", label: "Wait", enabled: false },
    ];
    expect(questionFallbackView(cliQuestion({ controls }))).toMatchObject({ options: ["Yes", "No"], text: false, controls });
    // A CLI selector takes its choices one at a time, multi-select or not.
    expect(questionFallbackView(cliQuestion({}, { multi: true })).options).toEqual(["Yes", "No"]);
    expect(questionFallbackView(cliQuestion({ interaction: "custom_editor" }))).toMatchObject({
      options: [],
      text: true,
    });
  });

  it("drops CLI controls that are not usable", () => {
    const view = questionFallbackView(
      cliQuestion({ controls: [{ id: "a", label: "A" }, null, { id: 1, label: "B" }, { id: "c", label: "C", enabled: true }] as never }),
    );
    expect(view.controls).toEqual([
      { id: "a", label: "A", enabled: false },
      { id: "c", label: "C", enabled: true },
    ]);
    expect(questionFallbackView(cliQuestion({ controls: "x" as never })).controls).toEqual([]);
  });

  it("treats a CLI block without a request id as a workflow gate", () => {
    expect(questionFallbackView(question({ cli: { requestId: "" } as never }))).toMatchObject({ text: true });
  });
});

describe("questionFallbackSubmission", () => {
  it("sends a workflow choice or free text as the full card does", () => {
    expect(questionFallbackSubmission(question(), { kind: "option", label: "Yes" })).toEqual({ selected: ["Yes"] });
    expect(questionFallbackSubmission(question(), { kind: "text", text: "  later  " })).toEqual({
      selected: [],
      custom: "later",
    });
  });

  it("sends nothing for blank text", () => {
    expect(questionFallbackSubmission(question(), { kind: "text", text: "   " })).toBeNull();
    expect(questionFallbackSubmission(cliQuestion({ interaction: "custom_editor" }), { kind: "text", text: "" })).toBeNull();
  });

  it("binds a CLI answer to the request that was on screen", () => {
    expect(questionFallbackSubmission(cliQuestion({}), { kind: "option", label: "No" })).toEqual({
      selected: [],
      cli: { requestId: "req-1", answer: { kind: "value", value: "No" } },
    });
    // An editor's text is sent as typed.
    expect(
      questionFallbackSubmission(cliQuestion({ interaction: "clarification_editor" }), { kind: "text", text: " a\nb " }),
    ).toEqual({ selected: [], cli: { requestId: "req-1", answer: { kind: "value", value: " a\nb " } } });
    expect(questionFallbackSubmission(cliQuestion({}), { kind: "control", id: "skip" })).toEqual({
      selected: [],
      cli: { requestId: "req-1", answer: { kind: "control", controlId: "skip" } },
    });
  });

  it("has no control to press on a workflow gate", () => {
    expect(questionFallbackSubmission(question(), { kind: "control", id: "skip" })).toBeNull();
  });
});
