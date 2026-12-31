import { describe, expect, it, vi } from "vitest";
import { gjcDefaultPreset } from "./gjc-default-preset";

const listing = (provider: string) =>
  `Canonical models\nopenai-codex-like  x\n\nProvider models\nprovider        model    context  max-out  thinking  images\n${provider}  gpt-x    1M       64K      low       yes\n`;

describe("gjcDefaultPreset", () => {
  it("hands over a preset the user chose without asking GJC anything", async () => {
    const models = vi.fn(async () => "");
    expect(await gjcDefaultPreset(async () => " astra ", models)()).toBe("astra");
    expect(await gjcDefaultPreset(async () => undefined, models)()).toBeUndefined();
    expect(models).not.toHaveBeenCalled();
  });

  it("uses the built-in default only when Codex is signed in to GJC", async () => {
    expect(await gjcDefaultPreset(async () => "codex-medium", async () => listing("openai-codex"))()).toBe("codex-medium");
    expect(await gjcDefaultPreset(async () => "codex-medium", async () => listing("agy         "))()).toBeUndefined();
    expect(await gjcDefaultPreset(async () => "codex-medium", async () => Promise.reject(new Error("no gjc")))()).toBeUndefined();
  });

  it("asks once, then again later so a new sign-in is noticed", async () => {
    let at = 0;
    let provider = "agy         ";
    const models = vi.fn(async () => listing(provider));
    const preset = gjcDefaultPreset(async () => "codex-medium", models, () => at);
    await Promise.all([preset(), preset()]);
    expect(models).toHaveBeenCalledTimes(1);
    provider = "openai-codex";
    at = 5 * 60_000;
    expect(await preset()).toBe("codex-medium");
    expect(models).toHaveBeenCalledTimes(2);
  });
});
