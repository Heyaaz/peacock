/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuestionActivity } from "../backend/types";
import { QuestionBanner } from "./question-card";
import { QuestionFailureCard } from "./question-failure";
import { itemFailureText } from "./render-failure";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let root: Root;
let host: HTMLDivElement;
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  logged.mockRestore();
});

async function banner(pending: QuestionActivity[], onAnswer = vi.fn()): Promise<typeof onAnswer> {
  await act(async () => {
    root.render(
      createElement(
        "div",
        null,
        createElement("p", { id: "composer" }, "composer"),
        createElement(QuestionBanner, { pending, onAnswer }),
      ),
    );
  });
  return onAnswer;
}

function fallback(): HTMLElement | null {
  return host.querySelector('[data-render-failed="question"]');
}

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(label));
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

async function typeText(value: string): Promise<void> {
  const input = host.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error("no text field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the pinned question when its card cannot be drawn", () => {
  it("draws the usual card while the row is fine", async () => {
    await banner([question()]);
    expect(fallback()).toBeNull();
    expect(host.querySelector(".question-card")?.getAttribute("data-question-id")).toBe("g1");
  });

  it("keeps the window and still lets the question be answered with text", async () => {
    // Options that are not a list break the full card, which reads their length.
    const onAnswer = await banner([question({ options: null as never })]);
    expect(host.querySelector("#composer")?.textContent).toBe("composer");
    expect(fallback()?.textContent).toContain("Ship it?");
    expect(logged).toHaveBeenCalledWith(
      "[peacock] a card failed to render:",
      "pinned question",
      expect.any(Error),
      expect.any(String),
    );

    await typeText("  go ahead ");
    await act(async () => {
      button("보내기").click();
    });

    expect(onAnswer).toHaveBeenCalledTimes(1);
    const [id, submission, key] = onAnswer.mock.calls[0]!;
    expect(id).toBe("g1");
    expect(submission).toEqual({ selected: [], custom: "go ahead" });
    expect(key).toMatch(/^gajae-gate-g1-/u);
  });

  it("keeps the choices that send themselves when only another field broke the card", async () => {
    // A question that is not text breaks the full card's text parts, but its choices are intact.
    const onAnswer = await banner([question({ question: 42 as never })]);
    expect(fallback()).not.toBeNull();
    const labels = [...host.querySelectorAll(".question-option-label")].map((node) => node.textContent);
    expect(labels).toEqual(["Yes", "No"]);

    await act(async () => {
      button("No").click();
    });

    expect(onAnswer).toHaveBeenCalledWith("g1", { selected: ["No"] }, expect.stringMatching(/^gajae-gate-g1-/u));
  });

  it("answers a CLI question bound to its request", async () => {
    // A control list that is not a list breaks the CLI card, which reads its length.
    const onAnswer = await banner([
      question({
        id: "cli-ask:q1",
        cli: { requestId: "req-9", interaction: "selector", selectedOptions: [], controls: null as never },
      }),
    ]);
    expect(fallback()).not.toBeNull();

    await act(async () => {
      button("Yes").click();
    });

    expect(onAnswer).toHaveBeenCalledWith(
      "cli-ask:q1",
      { selected: [], cli: { requestId: "req-9", answer: { kind: "value", value: "Yes" } } },
      expect.any(String),
    );
  });

  it("offers a CLI question's controls, and not the disabled ones", async () => {
    const onAnswer = await banner([
      question({
        id: "cli-ask:q2",
        options: null as never,
        cli: {
          requestId: "req-2",
          interaction: "selector",
          selectedOptions: [],
          controls: [
            { id: "skip", label: "Skip", enabled: true },
            { id: "wait", label: "Wait", enabled: false },
          ],
        },
      }),
    ]);
    expect(button("Wait").disabled).toBe(true);
    await act(async () => {
      button("Skip").click();
    });
    expect(onAnswer).toHaveBeenCalledWith(
      "cli-ask:q2",
      { selected: [], cli: { requestId: "req-2", answer: { kind: "control", controlId: "skip" } } },
      expect.any(String),
    );
  });

  it("takes focus like the full card, and answers once per try", async () => {
    const onAnswer = await banner([question({ question: 42 as never })]);
    expect(document.activeElement).toBe(button("Yes"));

    await act(async () => {
      button("Yes").click();
    });
    await act(async () => {
      button("No").click();
    });
    // The second click is held back until the answer is settled.
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect([...host.querySelectorAll("button")].every((node) => node.disabled)).toBe(true);
  });

  it("opens again for another try when the answer was rejected", async () => {
    const first = question({ question: 42 as never });
    const onAnswer = await banner([first]);
    await act(async () => {
      button("Yes").click();
    });
    expect(button("No").disabled).toBe(true);

    await banner([{ ...first, status: "rejected", error: "Pick one of the listed answers" }], onAnswer);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Pick one of the listed answers");
    expect(button("No").disabled).toBe(false);
  });

  it("opens again for the next step of a CLI question, which keeps its id and changes its request", async () => {
    const step = (requestId: string): QuestionActivity =>
      question({
        id: "cli-ask:q1",
        cli: { requestId, interaction: "selector", selectedOptions: [], controls: null as never },
      });
    const onAnswer = await banner([step("req-1")]);
    await act(async () => {
      button("Yes").click();
    });
    expect(button("No").disabled).toBe(true);

    // Same id, same status, no error: only the request moved on.
    await banner([step("req-2")], onAnswer);
    expect(button("No").disabled).toBe(false);
    await act(async () => {
      button("No").click();
    });
    expect(onAnswer).toHaveBeenLastCalledWith(
      "cli-ask:q1",
      { selected: [], cli: { requestId: "req-2", answer: { kind: "value", value: "No" } } },
      expect.any(String),
    );
  });

  it("keeps its own try open across steps of a CLI question when it stays mounted", async () => {
    // Through the banner a new row remounts the stand-in; drawn on its own it must reopen itself.
    const step = (requestId: string): QuestionActivity =>
      question({
        id: "cli-ask:q1",
        cli: { requestId, interaction: "selector", selectedOptions: [], controls: [] },
      });
    const onAnswer = vi.fn();
    const draw = (item: QuestionActivity) =>
      act(async () => {
        root.render(createElement(QuestionFailureCard, { item, onAnswer, idempotencyKey: (id: string) => `key-${id}` }));
      });

    await draw(step("req-1"));
    await act(async () => {
      button("Yes").click();
    });
    expect(button("No").disabled).toBe(true);

    await draw(step("req-2"));
    expect(button("No").disabled).toBe(false);
    await act(async () => {
      button("No").click();
    });
    expect(onAnswer).toHaveBeenLastCalledWith(
      "cli-ask:q1",
      { selected: [], cli: { requestId: "req-2", answer: { kind: "value", value: "No" } } },
      "key-cli-ask:q1",
    );
  });

  it("goes back to the full card when the row stops breaking it", async () => {
    await banner([question({ options: null as never })]);
    expect(fallback()).not.toBeNull();
    await banner([question({ status: "pending" })]);
    expect(fallback()).toBeNull();
    expect(host.querySelector(".question-option")).not.toBeNull();
  });

  it("offers no input for a question that is not waiting", async () => {
    await banner([question({ question: 42 as never, status: "answered", answerable: false })]);
    expect(fallback()).not.toBeNull();
    expect(host.querySelector("input")).toBeNull();
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("the transcript copy of a question", () => {
  it("shows the question's words when its row cannot be drawn", () => {
    expect(itemFailureText(question())).toBe("Ship it?");
  });
});
