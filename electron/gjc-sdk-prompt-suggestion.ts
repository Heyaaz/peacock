import type { GjcSetting } from "../shared/gjc-settings.js";
import { listGjcSettings } from "./gjc-config.js";
import {
  PROMPT_SUGGESTION_MAX_CHARS,
  PROMPT_SUGGESTION_REQUEST,
  PROMPT_SUGGESTION_TIMEOUT_MS,
  parsePromptSuggestion,
} from "../shared/omp-rpc/prompt-suggestion.js";

export {
  PROMPT_SUGGESTION_MAX_CHARS,
  PROMPT_SUGGESTION_REQUEST,
  PROMPT_SUGGESTION_TIMEOUT_MS,
  parsePromptSuggestion,
};

export interface PromptSuggestionHost {
  promptSuggestionsEnabled(): Promise<boolean>;
  sdkOperations(sessionId: string): Promise<Set<string>>;
  controlSession(
    sessionId: string,
    operation: "btw.ask",
    input: { question: string },
    options: { timeoutMs: number },
  ): Promise<Record<string, unknown> | undefined>;
}

export async function suggestNextInput(
  host: PromptSuggestionHost,
  sessionId: string,
): Promise<string | null> {
  if (!(await host.promptSuggestionsEnabled())) return null;
  if (!(await host.sdkOperations(sessionId)).has("btw.ask")) return null;
  try {
    const result = await host.controlSession(
      sessionId,
      "btw.ask",
      { question: PROMPT_SUGGESTION_REQUEST },
      { timeoutMs: PROMPT_SUGGESTION_TIMEOUT_MS },
    );
    return typeof result?.reply === "string" ? parsePromptSuggestion(result.reply) : null;
  } catch {
    return null;
  }
}

const SETTING_TTL_MS = 30_000;

export class PromptSuggestionSetting {
  private cached?: { at: number; value: Promise<boolean> };

  constructor(
    private readonly executable: () => Promise<string>,
    private readonly now: () => number = Date.now,
    private readonly list: (executable: string) => Promise<GjcSetting[]> = listGjcSettings,
  ) {}

  enabled(): Promise<boolean> {
    const cached = this.cached;
    if (cached && this.now() - cached.at < SETTING_TTL_MS) return cached.value;
    const value = this.executable()
      .then((executable) => this.list(executable))
      .then((settings) => settings.find((setting) => setting.key === "promptSuggestions")?.value === true)
      .catch(() => false);
    this.cached = { at: this.now(), value };
    return value;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}
