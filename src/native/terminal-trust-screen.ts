import type { AgentKindId } from "../../shared/agent-contract";

export interface TrustScreen {
  kind: "trust";
  path: string;
  repository?: true;
  folder?: string;
  wrapped?: true;
  selected: "trust" | "other";
  toward: "up" | "down";
}

export type StartupScreen = TrustScreen | { kind: "dialog" };

export type TurnScreen = "asking" | "clear" | "unclear";

export interface TrustPlace {
  workspace: string;
  repositoryRoot?: string;
}

export interface TrustTarget {
  path: string;
  repository?: true;
  workspace?: string;
}

type Subject = Pick<TrustScreen, "path" | "repository" | "folder" | "wrapped">;

interface TrustHeading {
  header: string;
  trust: string;
  subject(block: readonly string[]): Subject | undefined;
}

interface TrustLayout {
  question: string;
  footers: readonly string[];
  cursor: string;
  others: readonly string[];
  headings: readonly TrustHeading[];
}

const OPENED_FROM = "Opened from";
const CODEX_ROOT_NOTE = "Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:";

function subjectOf(path: readonly string[], folder?: readonly string[], repository = false): Subject | undefined {
  const shown = path.join("");
  const opened = folder?.join("");
  if (!shown.startsWith("/") || (opened !== undefined && !opened.startsWith("/"))) return undefined;
  return {
    path: shown,
    ...(repository ? { repository: true as const } : {}),
    ...(opened !== undefined ? { folder: opened } : {}),
    ...(path.length > 1 || (folder?.length ?? 0) > 1 ? { wrapped: true as const } : {}),
  };
}

function claudeSubject(block: readonly string[], repository: boolean): Subject | undefined {
  const boxed = block[0]?.startsWith("│") ?? false;
  if (block.some((line) => line.startsWith("│") !== boxed)) return undefined;
  const parts = boxed ? block.map((line) => line.replace(/^│\s*/u, "")) : block;
  const opened = parts.findIndex((line) => line.startsWith(OPENED_FROM));
  const path = opened < 0 ? parts : parts.slice(0, opened);
  if (opened < 0) return boxed || path.length === 1 ? subjectOf(path, undefined, repository) : undefined;
  const folder = [parts[opened]!.slice(OPENED_FROM.length).trim(), ...parts.slice(opened + 1)].filter(Boolean);
  if (!repository || (!boxed && (path.length !== 1 || folder.length !== 1))) return undefined;
  return subjectOf(path, folder, true);
}

function codexSubject(block: readonly string[]): Subject | undefined {
  const note = block.findIndex((line) => line.startsWith("Note:"));
  if (note < 0) return subjectOf(block);
  const end = block.findIndex((line, row) => row >= note && line.endsWith("repository root:"));
  if (end < 0 || block.slice(note, end + 1).join(" ") !== CODEX_ROOT_NOTE) return undefined;
  return subjectOf(block.slice(end + 1), block.slice(0, note), true);
}

const LAYOUTS: Partial<Record<AgentKindId, TrustLayout>> = {
  claude: {
    question: "Files here can run code without asking.",
    footers: ["enter to confirm · esc to cancel"],
    cursor: "❯",
    others: ["No, exit"],
    headings: [
      { header: "Trust this folder?", trust: "Yes, I trust this folder", subject: (block) => claudeSubject(block, false) },
      {
        header: "Trust this repository?",
        trust: "Yes, I trust this repository",
        subject: (block) => claudeSubject(block, true),
      },
    ],
  },
  codex: {
    question: "Trust this folder? Codex can read, edit, and run files here",
    footers: [
      "enter continue · esc back · ⌃c quit",
      "enter continue · esc back",
      "enter continue · esc quit",
      "enter continue · esc cancel",
    ],
    cursor: "›",
    others: ["2. Quit", "2. Back to Agent Command Center", "2. Keep current directory"],
    headings: [{ header: "Folder access", trust: "1. Trust and continue", subject: codexSubject }],
  },
};

const DIALOG_FOOTER =
  /\benter\b(?:\s*\/\s*\w+)?(?:\s+to)?\s+(?:confirm|continue|select)\b|\bpress enter\b(?!\s+to\s+(?:send|submit|queue)\b)/iu;
const RULE_LINE = /^\s*[╭╰╮╯─━]{8,}\s*$/u;
const PROMPT_LINE = /^\s*(?:[│┃]\s*)?[❯›>](?:\s|$)/u;
const MARKED_LINE = /^\s*[❯›>▶]/u;
const NUMBERED_LINE = /^\s*\d+[.)]\s/u;
const TRUST_WORDS = /do you trust|trust this (?:folder|repository)|trust the files/iu;
const ASK_FOOTER = /\besc to cancel\b|\benter to (?:select|confirm|submit)\b/iu;
const ASK_CHOICE = /^\s*(?:[│┃]\s*)?[❯›▶]\s*\d+[.)]\s/u;
const CODEX_COMPOSER = /^\s*›(?!\s*\d+[.)])/u;
const COMPOSER_TAIL = 6;

function paragraph(lines: readonly string[], from: number): string {
  const parts: string[] = [];
  for (let row = from; row < lines.length && lines[row]!.trim(); row += 1) parts.push(lines[row]!.trim());
  return parts.join(" ");
}

function choiceOf(
  layout: TrustLayout,
  trustLabel: string,
  rows: readonly string[],
): Pick<TrustScreen, "selected" | "toward"> | undefined {
  const label = (line: string) => {
    const text = line.trim();
    return text.startsWith(layout.cursor) ? text.slice(layout.cursor.length).trim() : text;
  };
  const matching = (test: (line: string) => boolean) => rows.flatMap((line, row) => (test(line) ? [row] : []));
  const marked = matching((line) => MARKED_LINE.test(line));
  const trust = matching((line) => label(line) === trustLabel);
  const other = matching((line) => layout.others.includes(label(line)));
  if (marked.length !== 1 || trust.length !== 1 || other.length !== 1) return undefined;
  const [yes, no] = [trust[0]!, other[0]!];
  const first = Math.min(yes, no);
  if (Math.abs(yes - no) !== 1 || (marked[0] !== yes && marked[0] !== no)) return undefined;
  if (rows[first - 1]?.trim() !== "" || rows.slice(first + 2).some((line) => line.trim())) return undefined;
  if (rows.slice(0, first).some((line) => NUMBERED_LINE.test(line))) return undefined;
  return { selected: marked[0] === yes ? "trust" : "other", toward: yes > no ? "down" : "up" };
}

function trustScreen(layout: TrustLayout, lines: readonly string[]): TrustScreen | undefined {
  if (!layout.footers.includes(lines.at(-1)?.trim() ?? "")) return undefined;
  const header = lines.findLastIndex((line) => layout.headings.some((heading) => line.trim() === heading.header));
  const heading = layout.headings.find((candidate) => lines[header]?.trim() === candidate.header);
  if (!heading) return undefined;
  const question = lines.findIndex(
    (line, row) => row > header && line.trim() !== "" && paragraph(lines, row).startsWith(layout.question),
  );
  if (question < 0) return undefined;
  const subject = heading.subject(
    lines
      .slice(header + 1, question)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const choice = choiceOf(layout, heading.trust, lines.slice(question, -1));
  return subject && choice ? { kind: "trust", ...subject, ...choice } : undefined;
}

export function readStartupScreen(agentKind: AgentKindId, screen: readonly string[]): StartupScreen | undefined {
  let end = screen.length;
  while (end > 0 && !screen[end - 1]!.trim()) end -= 1;
  const lines = screen.slice(0, end);
  const layout = LAYOUTS[agentKind];
  const trust = layout ? trustScreen(layout, lines) : undefined;
  if (trust) return trust;
  return DIALOG_FOOTER.test(lines.at(-1) ?? "") ? { kind: "dialog" } : undefined;
}

export function screenQuestion(screen: readonly string[]): string {
  const blocks: string[][] = [];
  let block: string[] = [];
  for (const line of [...screen, ""]) {
    if (line.trim()) block.push(line);
    else if (block.length) {
      blocks.push(block);
      block = [];
    }
  }
  let choices = blocks.findLastIndex((lines) => lines.some((line) => MARKED_LINE.test(line)));
  while (choices > 0 && blocks[choices - 1]!.some((line) => NUMBERED_LINE.test(line))) choices -= 1;
  const letters = (lines: readonly string[]) => lines.join("").replace(/[^\p{L}]+/gu, "");
  const asked = (choices < 0 ? blocks : blocks.slice(0, choices)).map(letters).filter(Boolean).slice(-2).join(" ");
  return asked || letters(blocks.flat());
}

function inputBoxRow(lines: readonly string[]): number {
  return lines.findLastIndex(
    (line, row) => PROMPT_LINE.test(line) && RULE_LINE.test(lines[row - 1] ?? "") && RULE_LINE.test(lines[row + 1] ?? ""),
  );
}

function codexComposerRow(lines: readonly string[]): number {
  const row = lines.findLastIndex((line) => CODEX_COMPOSER.test(line));
  return row >= 0 && lines.slice(row + 1).filter((line) => line.trim()).length < COMPOSER_TAIL ? row : -1;
}

export function readTurnScreen(agentKind: "claude" | "codex", screen: readonly string[]): TurnScreen {
  const drawn = screen.filter((line) => line.trim());
  if (drawn.length === 0) return "unclear";
  if (readStartupScreen(agentKind, screen) || drawn.slice(-3).some((line) => ASK_FOOTER.test(line))) return "asking";
  const input = agentKind === "claude" ? inputBoxRow(screen) : codexComposerRow(screen);
  if (screen.findLastIndex((line) => ASK_CHOICE.test(line)) > input) return "asking";
  return input >= 0 ? "clear" : "unclear";
}

export function typingBlocker(
  agentKind: AgentKindId,
  screen: readonly string[] | undefined,
): "trust" | "dialog" | "unreadable" | undefined {
  if (!screen?.some((line) => line.trim())) return "unreadable";
  const found = readStartupScreen(agentKind, screen);
  if (found?.kind === "trust") return "trust";
  if (!found && inputBoxRow(screen) >= 0) return undefined;
  if (screen.some((line) => TRUST_WORDS.test(line))) return "trust";
  return found ? "dialog" : undefined;
}

function plainPath(path: string): string {
  return path
    .normalize("NFC")
    .replace(/(?<=.)\/+$/u, "")
    .replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/u, "");
}

export function samePath(shown: string, known: string, wrapped = false): boolean {
  const flat = (path: string) => (wrapped ? plainPath(path).replace(/\s+/gu, "") : plainPath(path));
  return flat(shown) === flat(known);
}

export function trustTarget(screen: TrustScreen, place: TrustPlace): TrustTarget | undefined {
  if (!screen.repository)
    return samePath(screen.path, place.workspace, screen.wrapped) ? { path: place.workspace } : undefined;
  const root = place.repositoryRoot;
  if (!root || !samePath(screen.path, root, screen.wrapped)) return undefined;
  if (screen.folder !== undefined && !samePath(screen.folder, place.workspace, screen.wrapped)) return undefined;
  return { path: root, repository: true, ...(samePath(root, place.workspace) ? {} : { workspace: place.workspace }) };
}

export function trustRootFromGit(commonDirOutput: string): string | undefined {
  const lines = commonDirOutput.split(/\r?\n/u).filter(Boolean);
  const commonDir = lines.length === 1 ? lines[0]!.replace(/\/+$/u, "") : "";
  if (!commonDir.startsWith("/") || !commonDir.endsWith("/.git")) return undefined;
  return commonDir.slice(0, -"/.git".length) || undefined;
}
