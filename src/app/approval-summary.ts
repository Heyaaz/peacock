/*
 * Reading an approval's arguments by their names (which ones say where a call goes, what it
 * is called, what it writes) and the step that turns an HTML body into its words follow
 * OpenBot's `actionSummary` and `plainText` in shared/tool-name.ts (MIT, CopilotKit/openbot),
 * rewritten here for Peacock's tools and Korean labels.
 */
import type { ToolActivity } from "../backend/types";
import { t } from "../i18n";
import { parseToolInput } from "./tool-summary";

/**
 * What an approval card says about a call, in words: the arguments are read by
 * their names ("command" is the command to run, "path" the file it touches, "url"
 * the address it opens, "to" who it goes to), never printed as the JSON the
 * runtime sent. A name this table does not know is kept as a "key: value" line
 * the card folds away. The raw input stays behind 상세 내용 보기.
 *
 * Read from the shape of the arguments rather than from a list of tools, so a
 * tool nobody has seen before still reads the same way.
 */
export interface ApprovalField {
  /** The argument it was read from, for a stable key. */
  key: string;
  label: string;
  value: string;
  /** A command, a path or an address: shown in the monospace face. */
  code: boolean;
  /** The value was cut short; the card says so, and the rest is behind 상세 내용 보기. */
  truncated?: true;
}

export interface ApprovalDescription {
  fields: ApprovalField[];
  /** Arguments the table has no words for, as "key: value", folded on the card. */
  rest: { key: string; value: string; truncated?: true }[];
}

type ApprovalSubject = Pick<ToolActivity, "name" | "command" | "targetPath">;

interface FieldRule {
  /** Argument names as normalised by `normalizeKey`. */
  names: readonly string[];
  label: (tool: string) => string;
  code: boolean;
  /**
   * Never cut: what is approved must be all there is to read. The card scrolls a long value
   * instead, so a command is not approved on the strength of its first screenful.
   */
  whole?: boolean;
  /** The value is a message: a body that carries HTML reads as its words. */
  prose?: boolean;
  /** A diff on the card already says it, so the line is left out then. */
  byDiff?: boolean;
}

const DELETE_TOOL = /delete|remove|unlink|trash|\brm\b/iu;
const EDIT_TOOL = /edit|write|patch|replace|update|create|save|notebook|insert|append|rename|move/iu;
const SEARCH_TOOL = /find|search|grep|glob|\bls\b|list|tree/iu;
const READ_TOOL = /read|view|open|cat/iu;

/** The file argument, named for what the tool does to it. */
function pathLabel(tool: string): string {
  if (DELETE_TOOL.test(tool)) return t("지울 파일");
  if (EDIT_TOOL.test(tool)) return t("바꿀 파일");
  if (SEARCH_TOOL.test(tool)) return t("살펴볼 경로");
  if (READ_TOOL.test(tool)) return t("읽을 파일");
  return t("대상 경로");
}

/** In the order the card lists them: what runs, where, who gets it, what it says. */
const RULES: readonly FieldRule[] = [
  { names: ["command", "cmd", "commandline", "script"], label: () => t("실행할 명령"), code: true, whole: true },
  { names: ["cwd", "workdir", "workingdirectory"], label: () => t("실행 위치"), code: true },
  {
    names: ["path", "filepath", "file", "filename", "notebookpath", "targetfile", "targetpath", "directory", "dir"],
    label: pathLabel,
    code: true,
    byDiff: true,
  },
  { names: ["url", "uri", "href", "link", "endpoint"], label: () => t("열 주소"), code: true },
  { names: ["query", "pattern"], label: () => t("찾을 내용"), code: false },
  { names: ["to", "recipient", "recipients"], label: () => t("받는 사람"), code: false },
  { names: ["cc"], label: () => t("참조"), code: false },
  { names: ["bcc"], label: () => t("숨은 참조"), code: false },
  { names: ["subject"], label: () => t("메일 제목"), code: false },
  { names: ["title"], label: () => t("제목"), code: false },
  { names: ["body", "message", "text", "content", "markdown", "html"], label: () => t("내용"), code: false, prose: true },
  // omp's edit tool takes its patch as `input`
  { names: ["input", "patch", "diff"], label: () => t("변경 내용"), code: true, byDiff: true },
];

const PATH_RANK = RULES.findIndex((rule) => rule.label === pathLabel);

/** `file_path`, `filePath` and `File-Path` are one name. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

const VALUE_LIMIT = 1_200;
const REST_VALUE_LIMIT = 200;
const MAX_DEPTH = 3;

/** The text within `limit`, and whether anything was left off, for the card to say so. */
function fit(text: string, limit: number): { value: string; truncated?: true } {
  return text.length > limit ? { value: `${text.slice(0, limit).trimEnd()}…`, truncated: true } : { value: text };
}

/** An HTML body as its words, so the card shows the letter rather than its markup. */
function plainText(text: string): string {
  if (!/<\/?[a-z][^>]*>/iu.test(text)) return text;
  return text
    .replace(/<(br|\/p|\/div|\/li|\/h\d)\s*\/?>/giu, "\n")
    .replace(/<[^>]+>/gu, "")
    .replace(/&nbsp;/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** A value as a person reads it: a list as its items, a structure as "key: value" lines. */
function readable(value: unknown, depth = 0): string {
  if (value === undefined || value === null || depth > MAX_DEPTH) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const flat = value.every((entry) => typeof entry !== "object" || entry === null);
    return value
      .map((entry) => readable(entry, depth + 1))
      .filter(Boolean)
      .join(flat ? ", " : "\n");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, entry]) => {
        const text = readable(entry, depth + 1);
        return text ? [`${key}: ${text.includes("\n") ? `\n${text}` : text}`] : [];
      })
      .join("\n");
  }
  return "";
}

function ruleFor(key: string): FieldRule | undefined {
  const name = normalizeKey(key);
  return RULES.find((rule) => rule.names.includes(name));
}

/**
 * The call's arguments as labelled lines, listed in a fixed order, and the ones
 * with no words kept apart. A call whose input is not JSON is one line: the
 * command for a shell tool, the request as written for any other. `diffShown`
 * leaves out what the card's diff already shows: the file and the patch.
 */
export function describeApprovalInput(tool: ApprovalSubject, options: { diffShown?: boolean } = {}): ApprovalDescription {
  const input = parseToolInput(tool.command);
  const found: { rank: number; field: ApprovalField }[] = [];
  const rest: ApprovalDescription["rest"] = [];
  if (input.record) {
    for (const [key, raw] of Object.entries(input.record)) {
      const rule = ruleFor(key);
      let value = readable(raw);
      if (!value || (rule?.byDiff && options.diffShown)) continue;
      if (!rule) {
        rest.push({ key, ...fit(value.replace(/\s*\n\s*/gu, " · ").replace(/\s+/gu, " "), REST_VALUE_LIMIT) });
        continue;
      }
      if (rule.prose) value = plainText(value);
      found.push({
        rank: RULES.indexOf(rule),
        field: { key, label: rule.label(tool.name), ...(rule.whole ? { value } : fit(value, VALUE_LIMIT)), code: rule.code },
      });
    }
  } else if (input.text) {
    const shell = /^(bash|sh|shell|exec|run)/iu.test(tool.name);
    found.push({
      rank: 0,
      field: {
        key: shell ? "command" : "request",
        label: shell ? t("실행할 명령") : t("요청 내용"),
        // a shell tool's whole input is its command, which is never cut
        ...(shell ? { value: input.text } : fit(input.text, VALUE_LIMIT)),
        code: true,
      },
    });
  }
  if (tool.targetPath && !options.diffShown && !found.some(({ rank }) => rank === PATH_RANK))
    found.push({ rank: PATH_RANK, field: { key: "path", label: pathLabel(tool.name), value: tool.targetPath, code: true } });
  found.sort((left, right) => left.rank - right.rank);
  return { fields: found.map(({ field }) => field), rest };
}
