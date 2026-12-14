
export const FALLBACK_UTF8_LOCALE = "en_US.UTF-8";

const DEFAULT_REGION: Readonly<Record<string, string>> = {
  ar: "SA",
  cs: "CZ",
  da: "DK",
  de: "DE",
  el: "GR",
  en: "US",
  es: "ES",
  fi: "FI",
  fr: "FR",
  he: "IL",
  hu: "HU",
  it: "IT",
  ja: "JP",
  ko: "KR",
  nb: "NO",
  nl: "NL",
  no: "NO",
  pl: "PL",
  pt: "BR",
  ru: "RU",
  sv: "SE",
  th: "TH",
  tr: "TR",
  uk: "UA",
  vi: "VN",
  zh: "CN",
};

const LOCALE_NAME = /^([A-Za-z]{2,3})(?:[-_]([A-Za-z]{4}))?(?:[-_]([A-Za-z]{2}|\d{3}))?(?:$|[-_.@])/u;

export function utf8LocaleName(appLocale: string | null | undefined): string {
  const match = LOCALE_NAME.exec((appLocale ?? "").trim());
  if (!match) return FALLBACK_UTF8_LOCALE;
  const language = match[1]!.toLowerCase();
  const script = match[2]?.toLowerCase();
  const region = match[3];
  if (region && /^[A-Za-z]{2}$/u.test(region)) return `${language}_${region.toUpperCase()}.UTF-8`;
  if (language === "zh" && script === "hant") return "zh_TW.UTF-8";
  const fallback = DEFAULT_REGION[language];
  return fallback ? `${language}_${fallback}.UTF-8` : FALLBACK_UTF8_LOCALE;
}

export function hasLocale(env: Readonly<Record<string, string | undefined>>): boolean {
  return ["LANG", "LC_ALL", "LC_CTYPE"].some((name) => Boolean(env[name]));
}

export function withUtf8Locale<T extends Record<string, string | undefined>>(
  env: T,
  appLocale?: string | null,
): T {
  if (hasLocale(env)) return env;
  return { ...env, LANG: utf8LocaleName(appLocale ?? registeredLocale) };
}

let registeredLocale: string | undefined;

export function setShellAppLocale(appLocale: string | undefined): void {
  registeredLocale = appLocale;
}
