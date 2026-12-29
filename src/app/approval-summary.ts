/*
 * Reading an approval's arguments by their names (which ones say where a call goes, what it
 * is called, what it writes) and the step that turns an HTML body into its words follow
 * OpenBot's `actionSummary` and `plainText` in shared/tool-name.ts (MIT, CopilotKit/openbot),
 * rewritten here for Themis's tools and Korean labels.
 */
import type { ToolActivity } from "../backend/types";
import { t } from "../i18n";
import { parseToolInput } from "./tool-summary";

export interface ApprovalField {
  key: string;
  label: string;
  value: string;
  code: boolean;
  truncated?: true;
}

export interface ApprovalDescription {
  fields: ApprovalField[];
  rest: { key: string; value: string; truncated?: true }[];
}

type ApprovalSubject = Pick<ToolActivity, "name" | "command" | "targetPath">;

interface FieldRule {
  names: readonly string[];
  label: (tool: string) => string;
  code: boolean;
  whole?: boolean;
  prose?: boolean;
  byDiff?: boolean;
}

const DELETE_TOOL = /delete|remove|unlink|trash|\brm\b/iu;
const EDIT_TOOL = /edit|write|patch|replace|update|create|save|notebook|insert|append|rename|move/iu;
const SEARCH_TOOL = /find|search|grep|glob|\bls\b|list|tree/iu;
const READ_TOOL = /read|view|open|cat/iu;

function pathLabel(tool: string): string {
  if (DELETE_TOOL.test(tool)) return t("지울 파일");
  if (EDIT_TOOL.test(tool)) return t("바꿀 파일");
  if (SEARCH_TOOL.test(tool)) return t("살펴볼 경로");
  if (READ_TOOL.test(tool)) return t("읽을 파일");
  return t("대상 경로");
}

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
  { names: ["input", "patch", "diff"], label: () => t("변경 내용"), code: true, byDiff: true },
];

const PATH_RANK = RULES.findIndex((rule) => rule.label === pathLabel);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

const VALUE_LIMIT = 1_200;
const REST_VALUE_LIMIT = 200;
const MAX_DEPTH = 3;

function fit(text: string, limit: number): { value: string; truncated?: true } {
  return text.length > limit ? { value: `${text.slice(0, limit).trimEnd()}…`, truncated: true } : { value: text };
}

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

function readable(value: unknown, cut: () => void, depth = 0): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (depth > MAX_DEPTH) {
    if (Object.keys(value).length === 0) return "";
    cut();
    return "…";
  }
  if (Array.isArray(value)) {
    const flat = value.every((entry) => typeof entry !== "object" || entry === null);
    return value
      .map((entry) => readable(entry, cut, depth + 1))
      .filter(Boolean)
      .join(flat ? ", " : "\n");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, entry]) => {
        const text = readable(entry, cut, depth + 1);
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

export function describeApprovalInput(tool: ApprovalSubject, options: { diffShown?: boolean } = {}): ApprovalDescription {
  const input = parseToolInput(tool.command);
  const found: { rank: number; field: ApprovalField }[] = [];
  const rest: ApprovalDescription["rest"] = [];
  if (input.record) {
    for (const [key, raw] of Object.entries(input.record)) {
      const rule = ruleFor(key);
      let deeper = false;
      let value = readable(raw, () => {
        deeper = true;
      });
      const hidden = (): { truncated?: true } => (deeper ? { truncated: true } : {});
      if (!value || (rule?.byDiff && options.diffShown)) continue;
      if (!rule) {
        rest.push({ key, ...fit(value.replace(/\s*\n\s*/gu, " · ").replace(/\s+/gu, " "), REST_VALUE_LIMIT), ...hidden() });
        continue;
      }
      if (rule.prose) value = plainText(value);
      found.push({
        rank: RULES.indexOf(rule),
        field: { key, label: rule.label(tool.name), ...(rule.whole ? { value } : fit(value, VALUE_LIMIT)), ...hidden(), code: rule.code },
      });
    }
  } else if (input.text) {
    const shell = /^(bash|sh|shell|exec|run)/iu.test(tool.name);
    found.push({
      rank: 0,
      field: {
        key: shell ? "command" : "request",
        label: shell ? t("실행할 명령") : t("요청 내용"),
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
