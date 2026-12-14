const ROUND_HEADER = /^Round\s+\d+\s*\|/iu;
const LIST_ITEM = /^(?:[-*•]|\d+[.)])\s/u;

interface QuestionParts {
  meta: string[];
  context: string;
  ask: string;
}

export function questionParts(text: string): QuestionParts {
  const lines = text.split("\n");
  const meta =
    lines.length > 1 && ROUND_HEADER.test(lines[0]!)
      ? lines.shift()!.split("|").map((part) => part.trim()).filter(Boolean)
      : [];
  const body = lines.join("\n").trim();
  const cut = body.lastIndexOf("\n");
  if (cut < 0) return { meta, context: "", ask: body };
  const last = body.slice(cut + 1);
  if (LIST_ITEM.test(last)) return { meta, context: body, ask: "" };
  return { meta, context: body.slice(0, cut).trimEnd(), ask: last };
}
