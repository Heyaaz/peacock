export const SESSION_WINDOW_BYTES = 512 * 1024;
export const CREDIT_QUERY = ["credit", "1"] as const;

export function encodeCreditText(bytes: number): string {
  return `c:${bytes}`;
}

export function parseCreditText(text: string): number | undefined {
  const digits = /^c:(0|[1-9][0-9]{0,9})$/.exec(text)?.[1];
  if (digits === undefined) return undefined;
  const bytes = Number(digits);
  return bytes <= 0xffff_ffff ? bytes : undefined;
}
