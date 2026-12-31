import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_MODEL_PRESET } from "../../shared/agent-contract";

const RECHECK_MS = 5 * 60_000;

export function gjcDefaultPreset(
  configured: () => Promise<string | undefined>,
  listModels: () => Promise<string> = () => invoke<string>("native_onboarding_gjc_models", {}),
  now: () => number = Date.now,
): () => Promise<string | undefined> {
  let checked: { at: number; codex: Promise<boolean> } | undefined;
  const codexSignedIn = (): Promise<boolean> => {
    if (!checked || now() - checked.at >= RECHECK_MS)
      checked = {
        at: now(),
        codex: listModels().then(
          (listing) => /^openai-codex\s{2,}/mu.test(listing),
          () => false,
        ),
      };
    return checked.codex;
  };
  return async () => {
    const preset = (await configured())?.trim();
    if (!preset) return undefined;
    return preset !== DEFAULT_MODEL_PRESET || (await codexSignedIn()) ? preset : undefined;
  };
}
