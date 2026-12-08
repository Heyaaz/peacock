/**
 * What is left of each subscription the app's agents run on, read from the
 * providers' own local traces.
 *
 * Nothing here calls a provider API except Antigravity, whose CLI answers a
 * `/usage` slash command locally. Codex records its windows in session rollouts
 * and Claude Code's status line writes them to `~/.claude/usage-history`, so the
 * numbers are as old as the last session: `recordedAt` says how old.
 */

/** A provider the rail can report on. */
export type ModelUsageProviderId = "claude" | "codex" | "antigravity";

/**
 * One window a provider meters.
 *
 * `five_hour` and `weekly` are the rolling windows Codex, Claude and Antigravity
 * share; `scoped` is a narrower limit a provider names itself, such as one model.
 */
export interface ModelUsageWindow {
  kind: "five_hour" | "weekly" | "scoped";
  /** The provider's own name for a `scoped` limit (a model, e.g. "Fable"). */
  label?: string;
  /** 0–100. The rail sorts a provider by its smallest one. */
  remainingPercent: number;
  /** ISO instant the window resets; absent when the provider reports none. */
  resetsAt?: string;
}

/** The limits one name covers: a provider, an account, or a model group inside one. */
export interface ModelUsageRow {
  label: string;
  windows: ModelUsageWindow[];
  /** The account the provider's CLI is signed in to, which is the one the rail leads with. */
  active?: boolean;
}

export type ModelUsageNote =
  /** The provider keeps no local trace of its windows yet. */
  | "no_local_record"
  /** The provider's CLI was not found on this Mac. */
  | "cli_missing"
  /** The CLI ran but answered without a reading. */
  | "read_failed"
  /** The CLI could not be run or did not answer in time. */
  | "cli_failed";

export interface ModelUsageSource {
  id: ModelUsageProviderId;
  /** The provider's name, as the rail shows it. */
  label: string;
  /**
   * What a row is: a sign-in the provider lets you switch between, or a name the
   * provider meters separately (Antigravity splits Gemini from Claude and GPT).
   *
   * The rail leads with one sign-in and counts the rest, because you are using one
   * account at a time; separate meters are all shown, because each has its own
   * answer. Absent means `group`.
   */
  rowKind?: "account" | "group";
  rows: ModelUsageRow[];
  /** When the numbers were recorded, not read: a local trace can be hours old. */
  recordedAt?: string;
  /** Why there are no numbers, when there are none. */
  note?: ModelUsageNote;
}

export interface ModelUsageReport {
  sources: ModelUsageSource[];
  readAt: string;
}

export const MODEL_USAGE_IPC = {
  read: "model-usage:read",
} as const;

export interface ModelUsageDesktopBridge {
  /** Reads every provider's local trace; a slow one is cached in the main process. */
  read(): Promise<ModelUsageReport>;
}
