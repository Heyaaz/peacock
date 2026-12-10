/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/hangul-keys.ts
 */

/**
 * The key each Hangul letter sits on in the standard 2-set (두벌식) layout, as typed: lowercase for the plain key, the
 * uppercase letter for a shifted one (the doubled consonants and ㅒ ㅖ). A chord on a Korean keyboard names the
 * physical key so Ctrl+ㅊ sends Ctrl+C without switching input methods.
 */
const TWO_SET: Readonly<Record<string, string>> = {
  ㅂ: "q",
  ㅈ: "w",
  ㄷ: "e",
  ㄱ: "r",
  ㅅ: "t",
  ㅛ: "y",
  ㅕ: "u",
  ㅑ: "i",
  ㅐ: "o",
  ㅔ: "p",
  ㅁ: "a",
  ㄴ: "s",
  ㅇ: "d",
  ㄹ: "f",
  ㅎ: "g",
  ㅗ: "h",
  ㅓ: "j",
  ㅏ: "k",
  ㅣ: "l",
  ㅋ: "z",
  ㅌ: "x",
  ㅊ: "c",
  ㅍ: "v",
  ㅠ: "b",
  ㅜ: "n",
  ㅡ: "m",
  ㅃ: "Q",
  ㅉ: "W",
  ㄸ: "E",
  ㄲ: "R",
  ㅆ: "T",
  ㅒ: "O",
  ㅖ: "P",
};

/** The Latin key under one Hangul letter, or undefined for anything else. */
export function twoSetKey(data: string): string | undefined {
  return TWO_SET[data];
}

export interface KeyChordEventLike {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
}

/**
 * Translates a Ctrl+<Korean 2-set key> chord into its ASCII control byte (`\x01`–`\x1a`).
 * Returns null for ordinary Latin keys or non-Ctrl events so the terminal handles them normally.
 */
export function ctrlChordFromHangulKey(event: KeyChordEventLike): string | null {
  if (!event.ctrlKey || event.metaKey || event.altKey) return null;
  const mapped = twoSetKey(event.key);
  if (mapped !== undefined) {
    const code = mapped.toLowerCase().charCodeAt(0) - 96;
    return code >= 1 && code <= 26 ? String.fromCharCode(code) : null;
  }
  // Some Korean IMEs report `key: "Process"` with physical `code: "KeyC"` while Ctrl is held.
  if ((event.key === "Process" || event.key === "Unidentified") && event.code && /^Key[A-Z]$/u.test(event.code)) {
    const code = event.code.charCodeAt(3) - 64;
    return code >= 1 && code <= 26 ? String.fromCharCode(code) : null;
  }
  return null;
}
