
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIR_CODE_LENGTH = 8;
export const PAIR_SLOT_LENGTH = 3;
export const PAIR_SLOT_PATTERN = /^[0-9A-HJKMNP-TV-Z]{3}$/;

export function normalizePairCode(typed: string): string | undefined {
  const code = typed.toUpperCase().replaceAll(/[\s-]/g, "").replaceAll(/[IL]/g, "1").replaceAll("O", "0");
  if (code.length !== PAIR_CODE_LENGTH) return undefined;
  return [...code].every((char) => CROCKFORD_ALPHABET.includes(char)) ? code : undefined;
}

export function pairSlotOf(code: string): string {
  return code.slice(0, PAIR_SLOT_LENGTH);
}
