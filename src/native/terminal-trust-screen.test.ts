import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderScreenLines } from "./terminal-screen";
import {
  readStartupScreen,
  readTurnScreen,
  samePath,
  trustRootFromGit,
  trustTarget,
  typingBlocker,
  type TrustScreen,
} from "./terminal-trust-screen";

const wasmPath = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string) =>
    new Response(readFileSync(fileURLToPath(url)), { headers: { "Content-Type": "application/wasm" } }),
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const ROOT = "/private/tmp/work/example-000000000000/projects/trust-fixturesx";
const LONG = "very-long-folder-name-used-to-force-the-trust-screen-to-wrap-its-path";

const screen = async (name: string, cols = 120) =>
  renderScreenLines(readFileSync(`src/native/__fixtures__/trust-screens/${name}.raw`, "utf8"), cols, 30, wasmPath);

const claudeLines = (selected: "no" | "yes", path = "/work/alpha") => [
  " Trust this folder?",
  "",
  ` ${path}`,
  "",
  " Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions",
  "",
  selected === "no" ? " ❯ No, exit" : "   No, exit",
  selected === "yes" ? " ❯ Yes, I trust this folder" : "   Yes, I trust this folder",
  "",
  " enter to confirm · esc to cancel",
  "",
];

describe("the real trust screens", () => {
  it("reads Claude Code 2.1.358, where No is selected first", async () => {
    expect(readStartupScreen("claude", await screen("claude-2.1.358-trust"))).toEqual({
      kind: "trust",
      path: `${ROOT}/claude-project`,
      selected: "other",
      toward: "down",
    });
  });

  it("reads Codex 0.180.0, where trusting is selected first", async () => {
    expect(readStartupScreen("codex", await screen("codex-0.180.0-trust"))).toEqual({
      kind: "trust",
      path: `${ROOT}/codex-git`,
      selected: "trust",
      toward: "up",
    });
  });

  it("reads Claude Code 2.1.358 after one Down arrow moved the choice to trust", async () => {
    expect(readStartupScreen("claude", await screen("claude-2.1.358-trust-after-down"))).toMatchObject({
      kind: "trust",
      path: `${ROOT}/claude-down-project`,
      selected: "trust",
    });
  });

  it("joins a folder name the terminal wrapped", async () => {
    const path = `${ROOT}/${LONG}/${LONG}-second`;
    expect(readStartupScreen("claude", await screen("claude-2.1.358-trust-wrapped"))).toMatchObject({ path });
    expect(readStartupScreen("codex", await screen("codex-0.180.0-trust-wrapped"))).toMatchObject({ path });
  });

  it("calls every other startup menu a dialog and never a trust screen", async () => {
    expect(readStartupScreen("claude", await screen("claude-2.1.358-onboarding"))).toEqual({ kind: "dialog" });
    expect(readStartupScreen("codex", await screen("codex-0.180.0-login"))).toEqual({ kind: "dialog" });
    expect(readStartupScreen("codex", await screen("codex-0.180.0-ready"))).toBeUndefined();
  });

  it("does not read one agent's screen as the other's", async () => {
    expect(readStartupScreen("codex", await screen("claude-2.1.358-trust"))).toEqual({ kind: "dialog" });
    expect(readStartupScreen("claude", await screen("codex-0.180.0-trust"))).toEqual({ kind: "dialog" });
  });
});

describe("what counts as the trust screen", () => {
  it("knows which choice is selected", () => {
    expect(readStartupScreen("claude", claudeLines("yes"))).toMatchObject({ kind: "trust", selected: "trust" });
    expect(readStartupScreen("claude", claudeLines("no"))).toMatchObject({ kind: "trust", selected: "other" });
  });

  it("is not fooled by the words left above a later screen", () => {
    expect(readStartupScreen("claude", [...claudeLines("yes"), " > Try asking a question", " ? for shortcuts"])).toBeUndefined();
  });

  it("refuses a screen with no choice or two choices selected", () => {
    const none = claudeLines("yes").map((line) => line.replace("❯", " "));
    const both = claudeLines("yes").map((line) => line.replace("   No", " ❯ No"));
    expect(readStartupScreen("claude", none)).toEqual({ kind: "dialog" });
    expect(readStartupScreen("claude", both)).toEqual({ kind: "dialog" });
  });

  it.each([
    ["claude", [" Allow Claude to run this command?", " ❯ 1. Yes", "   2. No", " enter to confirm · esc to cancel"]],
    ["codex", ["  Hooks need review", "› 1. Review hooks", "  2. Trust all and continue", "  enter continue · esc back"]],
    ["codex", ["  Update available", "› 1. Update now", "  2. Skip", "  Press enter to continue"]],
    ["codex", ["  Would you like to run the following command?", "› 1. Yes, proceed", "  Press enter to confirm or esc to cancel"]],
  ] as const)("leaves %s's other question alone", (agent, lines) => {
    expect(readStartupScreen(agent, lines)).toEqual({ kind: "dialog" });
  });

  it("compares the folder on the screen with the one the Mac knows", () => {
    expect(samePath("/private/tmp/work", "/tmp/work/")).toBe(true);
    expect(samePath("/Users/me/\u1112\u1161\u11ab", "/Users/me/\uD55C")).toBe(true);
    expect(samePath("/Users/me/work-2", "/Users/me/work")).toBe(false);
    expect(samePath("/private/Users/me/work", "/Users/me/work")).toBe(false);
  });
});

const PAD = "/private/tmp/example-00/s/000000000000/scratchpad";
const REPO = `${PAD}/rvw-trust/repo`;
const WT = `${PAD}/rvw-trust/wt`;
const LONG_REPO = `${PAD}/trust-r2/cap/repository-with-a-rather-long-name-so-the-trust-screen-has-to-wrap-it`;
const LONG_WT = `${LONG_REPO}.gajae-worktrees/delegated-worker-branch-with-a-long-descriptive-name`;
const MIXED_WT = `${PAD}/trust-r2/cap/a-worktree-directory-whose-name-is-long-enough-that-only-the-opened-from-line-has-to-wrap`;

const trustOf = async (agent: "claude" | "codex", name: string, cols = 120): Promise<TrustScreen> => {
  const found = readStartupScreen(agent, await screen(name, cols));
  expect(found).toMatchObject({ kind: "trust" });
  return found as TrustScreen;
};

describe("trust screens that speak of a whole repository", () => {
  it("reads Claude Code in a subfolder as trusting the repository it names", async () => {
    const found = await trustOf("claude", "claude-2.1.358-repository-subfolder");
    expect(found).toEqual({ kind: "trust", repository: true, path: REPO, selected: "other", toward: "down" });
  });

  it.each([
    ["claude-2.1.358-repository-worktree", 120, REPO, WT],
    ["claude-2.1.358-repository-worktree-wrapped", 120, LONG_REPO, LONG_WT],
    ["claude-2.1.358-repository-worktree-wrapped-opened", 120, `${PAD}/trust-r2/cap/s`, MIXED_WT],
    ["claude-2.1.358-repository-worktree-34cols", 34, LONG_REPO, LONG_WT],
  ] as const)("reads the repository and the worktree apart in %s", async (name, cols, root, folder) => {
    expect(await trustOf("claude", name, cols)).toMatchObject({ repository: true, path: root, folder, selected: "other" });
  });

  it.each([
    ["codex-0.180.0-repository-subfolder", `${REPO}/sub`],
    ["codex-0.180.0-repository-worktree", WT],
  ] as const)("reads Codex's repository root and working folder apart in %s", async (name, folder) => {
    expect(await trustOf("codex", name)).toMatchObject({ repository: true, path: REPO, folder, selected: "trust" });
  });

  it("does not call the home folder screen one that stays trusted", async () => {
    expect(readStartupScreen("claude", await screen("claude-2.1.358-home"))).toEqual({ kind: "dialog" });
  });
});

describe("narrow windows", () => {
  it.each([
    ["claude", "claude-2.1.358-trust-34cols", 34],
    ["codex", "codex-0.180.0-trust-34cols", 34],
    ["codex", "codex-0.180.0-trust-60cols", 60],
  ] as const)("reads %s's wrapped question and folder in %s", async (agent, name, cols) => {
    const found = await trustOf(agent, name, cols);
    expect(found).not.toHaveProperty("repository");
    expect(samePath(found.path, `${PAD}/rvw-trust/repo`, found.wrapped)).toBe(true);
  });

  it("refuses when the choices themselves did not fit", () => {
    const cut = claudeLines("yes").map((line) => line.replace("Yes, I trust this folder", "Yes, I trust this"));
    expect(readStartupScreen("claude", cut)).toEqual({ kind: "dialog" });
  });
});

describe("a narrow Codex repository screen, laid out as its source draws it", () => {
  it("joins the wrapped note and both folders", () => {
    const lines = [
      "  Folder access",
      "  /work/repository/packages/a",
      "  pp",
      "",
      "  Note: You’re in a",
      "  subdirectory of a Git",
      "  project. Trusting will apply",
      "  to the repository root:",
      "  /work/reposit",
      "  ory",
      "",
      "  Trust this folder? Codex can",
      "  read, edit, and run files",
      "  here.",
      "",
      "› 1. Trust and continue",
      "  2. Quit",
      "",
      "  enter continue · esc quit",
    ];
    expect(readStartupScreen("codex", lines)).toMatchObject({
      repository: true,
      path: "/work/repository",
      folder: "/work/repository/packages/app",
      wrapped: true,
    });
  });
});

describe("a screen with anything more to choose", () => {
  const codexChoices = ["› 1. Trust and continue", "  2. Back to Agent Command Center"];
  const codexLines = (after: readonly string[], choices: readonly string[] = codexChoices) => [
    "  Folder access",
    "  /work",
    "",
    "  Trust this folder? Codex can read, edit, and run files here",
    "",
    ...choices,
    "",
    ...after,
    "  enter continue · esc back · ⌃c quit",
  ];

  it("accepts the exact Codex screen it is checked against", () => {
    expect(readStartupScreen("codex", codexLines([]))).toMatchObject({ kind: "trust", path: "/work" });
  });

  it.each([
    ["a second marked line", codexLines(["› 3. Trust all hooks and continue", ""])],
    ["another option", codexLines(["  3. Trust all hooks and continue", ""])],
    ["another question below", codexLines(["  Trust all hooks too?", ""])],
    ["an unknown second choice", codexLines([], ["› 1. Trust and continue", "  2. Trust everything"])],
    ["an option right above", codexLines([], ["  0. Trust all hooks", ...codexChoices])],
  ])("refuses %s", (_why, lines) => {
    expect(readStartupScreen("codex", lines)).toEqual({ kind: "dialog" });
  });

  it("refuses a trust question repeated above another dialog's choices", () => {
    const forged = [
      " Some other question", "",
      " Trust this folder?", " /work", " Files here can run code without asking.",
      " No, exit", " ❯ Yes, I trust this folder", "",
      " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "",
      " enter to confirm · esc to cancel",
    ];
    expect(readStartupScreen("claude", forged)).toEqual({ kind: "dialog" });
  });

  it.each(["enter continue · esc quit", "enter continue · esc cancel", "enter continue · esc back"])(
    "accepts Codex's footer %s",
    (footer) => {
      const lines = [...codexLines([]).slice(0, -1), `  ${footer}`];
      expect(readStartupScreen("codex", lines)).toMatchObject({ kind: "trust" });
    },
  );
});

describe("what the Mac will let a phone trust", () => {
  const folder: TrustScreen = { kind: "trust", path: "/work/app", selected: "trust", toward: "up" };
  const repository: TrustScreen = { kind: "trust", repository: true, path: "/work", selected: "trust", toward: "up" };

  it("names the folder only when it is the one the Mac started the agent in", () => {
    expect(trustTarget(folder, { workspace: "/work/app" })).toEqual({ path: "/work/app" });
    expect(trustTarget(folder, { workspace: "/work", repositoryRoot: "/work/app" })).toBeUndefined();
  });

  it("names the repository only when the Mac's git agrees", () => {
    const place = { workspace: "/work/app", repositoryRoot: "/work" };
    expect(trustTarget(repository, place)).toEqual({ path: "/work", repository: true, workspace: "/work/app" });
    expect(trustTarget(repository, { workspace: "/work/app" })).toBeUndefined();
    expect(trustTarget(repository, { ...place, repositoryRoot: "/elsewhere" })).toBeUndefined();
    expect(trustTarget({ ...repository, folder: "/work/other" }, place)).toBeUndefined();
    expect(trustTarget({ ...repository, folder: "/work/app" }, place)).toMatchObject({ path: "/work" });
    expect(trustTarget(repository, { workspace: "/work", repositoryRoot: "/work" })).toEqual({ path: "/work", repository: true });
  });

  it.each([
    ["/work/.git\n", "/work"],
    ["/private/tmp/r/.git", "/private/tmp/r"],
    ["/work/.git/modules/library\n", undefined],
    ["/work/store.git\n", undefined],
    [".git\n", undefined],
    ["", undefined],
    ["/work/.git\n/other/.git\n", undefined],
  ])("takes the repository root from git's common directory %j", (output, root) => {
    expect(trustRootFromGit(output)).toBe(root);
  });
});

describe("whether it is safe to type a first message", () => {
  const RULE = "─".repeat(60);
  const ready = (above: string, hint = "  ? for shortcuts", prompt = " ❯ ") => [above, "", RULE, prompt, RULE, hint];

  it.each([
    ["the conversation speaks of trusting files", ready(" ● Only continue if you trust the files.")],
    ["the conversation asks whether you trust it", ready(" ● Do you trust this folder, the README asks.", "  ? for shortcuts", ' ❯ Try "fix the tests"')],
    ["a hint says to press enter to send", ready(" Welcome back", "  press enter to send · ctrl+o to select")],
    ["a hint says enter sends and tab selects", ready(" Welcome back", "  enter to send · tab to select model")],
  ])("is safe when %s", (_why, lines) => {
    expect(typingBlocker("claude", lines)).toBeUndefined();
  });

  it("is safe on Codex's real ready screen", async () => {
    expect(typingBlocker("codex", await screen("codex-0.180.0-ready"))).toBeUndefined();
  });

  it.each([
    ["an unknown question about trust", [" Do you trust the files here?", "", " ❯ Yes, go on", "   No, leave", "", " Enter to confirm · Esc to cancel"], "trust"],
    ["one between two lines", [" Do you trust the files here?", RULE, " ❯ Yes, go on", "   No, leave", RULE], "trust"],
    ["a bare question about trust", [" Do you trust this folder before going on?"], "trust"],
    ["a question that is not about trust", [" Pick a theme", "", " ❯ Dark", "   Light", "", " Press Enter to continue"], "dialog"],
    ["nothing drawn", ["", "  "], "unreadable"],
  ] as const)("is not safe on %s", (_why, lines, blocker) => {
    expect(typingBlocker("claude", lines)).toBe(blocker);
  });
});

describe("readTurnScreen", () => {
  const box = (...above: string[]) => [...above, "─".repeat(40), "❯ ", "─".repeat(40), "  ? for shortcuts"];

  it.each([
    ["claude", "a permission prompt", [" Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Tab to amend · ctrl+e to explain · Esc to cancel"]],
    ["claude", "a permission prompt whose footer is cut off", [" Do you want to proceed?", " ❯ 1. Yes", "   2. No"]],
    ["claude", "a question", [" Which one?", " ❯ 1. This", "   2. That", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"]],
    ["claude", "a plan approval", box(" Would you like to proceed?").slice(0, 1).concat([" ❯ 1. Yes, and auto-accept edits", "   2. No, keep planning", "", " ctrl-g to edit in VS Code"])],
    ["codex", "a command approval", ["  Would you like to run the following command?", "", "› 1. Yes, proceed (y)", "  2. No (esc)", "", "  Press enter to confirm or esc to cancel"]],
    ["codex", "a question", ["  Which one?", "", "› 1. This", "  2. That", "", "  tab to add notes | enter to submit answer | esc to interrupt"]],
  ] as const)("reads %s showing %s as asking", (kind, _what, lines) => {
    expect(readTurnScreen(kind, lines)).toBe("asking");
  });

  it.each([
    ["claude", box("✻ Cogitating… (esc to interrupt)", "")],
    ["claude", box(" 1. a list in the conversation", " ❯ 2. quoted there", "")],
    ["codex", ["• Working (5s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  100% context left · ? for shortcuts"]],
  ] as const)("reads %s with its input box as clear", (kind, lines) => {
    expect(readTurnScreen(kind, lines)).toBe("clear");
  });

  it("reads the real Codex screens", async () => {
    expect(readTurnScreen("codex", await screen("codex-0.180.0-ready"))).toBe("clear");
    expect(readTurnScreen("claude", await screen("claude-2.1.358-trust"))).toBe("asking");
  });

  it.each([
    [4, "clear"],
    [5, "clear"],
    [6, "unclear"],
  ] as const)("finds the Codex input line with %i drawn lines under it: %s", (below, verdict) => {
    const under = Array.from({ length: below }, (_, row) => `  line ${row}`);
    expect(readTurnScreen("codex", ["› Ask Codex to do anything", "", ...under])).toBe(verdict);
  });

  it.each([
    ["nothing drawn", ["", " "]],
    ["output without an input box", ["⏺ Bash(sleep 100)", "  ⎿  Running…"]],
  ] as const)("cannot tell from %s", (_why, lines) => {
    expect(readTurnScreen("claude", lines)).toBe("unclear");
  });
});
