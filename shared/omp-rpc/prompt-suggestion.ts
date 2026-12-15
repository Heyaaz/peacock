export const PROMPT_SUGGESTION_REQUEST = `<external_prompt_suggestion>This is an app-generated request for a suggested next user message. The user did not write this message.

Your suggestion will appear in the user's empty message composer. They can accept it, edit it, or ignore it; it will not be sent automatically.

Predict this user's next message from the whole conversation. Before choosing a new content question, consider whether they want an operation on material already produced. The object may be the assistant's own answer, a draft, a list, a comparison, or an external artifact. They may want to reuse it in a different form, make it easier to read or copy, obtain more items of the same kind, retry an earlier response after discussing its flaw, or make one precise change. Choose such a move only when the user's purpose, prior reactions, or intended use supports it. Preserve the actual object and requested deliverable; an adjacent explanation or extra content is a different action. If no transformation is supported, choose the strongest grounded question, reply, or continuation. Keep the necessary linked requirements, without inventing observations or a new agenda. Set suggestion to exactly one natural message in the user's voice, one line, at most 240 characters. No alternatives or explanation. Prefer a grounded prediction; use null only if every concrete next move is arbitrary.

Return only JSON matching this schema: {"type":"object","properties":{"suggestion":{"type":["string","null"]}},"required":["suggestion"],"additionalProperties":false}.</external_prompt_suggestion>`;

export const PROMPT_SUGGESTION_MAX_CHARS = 240;

export const PROMPT_SUGGESTION_TIMEOUT_MS = 30_000;

const NON_SINGLE_LINE = /[\p{Cc}\u2028\u2029]/u;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const EDGE_WHITE_SPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;

function hasMultipleTopLevelMembers(json: string): boolean {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < json.length; index += 1) {
    const char = json[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") depth -= 1;
    else if (char === "," && depth === 1) return true;
  }
  return false;
}

export function parsePromptSuggestion(answer: string): string | null {
  const reply = /^\s*```(?:json)?[ \t]*\n([\s\S]*?)\n```\s*$/u.exec(answer)?.[1] ?? answer;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "suggestion") return null;
  if (hasMultipleTopLevelMembers(reply)) return null;
  const value = (parsed as { suggestion: unknown }).suggestion;
  if (typeof value !== "string" || LONE_SURROGATE.test(value)) return null;
  const text = value.replace(EDGE_WHITE_SPACE, "");
  if (text.length === 0 || [...text].length > PROMPT_SUGGESTION_MAX_CHARS || NON_SINGLE_LINE.test(text))
    return null;
  return text;
}
