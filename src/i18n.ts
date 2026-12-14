import { useSyncExternalStore } from "react";
import { MESSAGES } from "./i18n-messages";

export type LanguageMode = "ko" | "en" | "system";
export type ResolvedLanguage = "ko" | "en";

const STORAGE_KEY = "gajae:language";

type Listener = () => void;
const listeners = new Set<Listener>();

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function isLanguageMode(value: unknown): value is LanguageMode {
  return value === "ko" || value === "en" || value === "system";
}

export function systemLanguage(
  languages: readonly string[] | undefined =
    typeof navigator === "undefined"
      ? undefined
      : navigator.languages?.length
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : undefined,
): ResolvedLanguage {
  return languages?.some((value) => value.toLowerCase().startsWith("ko"))
    ? "ko"
    : "en";
}

export function resolveLanguage(
  mode: LanguageMode,
  system: ResolvedLanguage = systemLanguage(),
): ResolvedLanguage {
  return mode === "system" ? system : mode;
}

export function readLanguageMode(
  storage: Pick<Storage, "getItem"> | null | undefined = browserStorage(),
): LanguageMode {
  try {
    const stored = storage?.getItem(STORAGE_KEY);
    return isLanguageMode(stored) ? stored : "ko";
  } catch {
    return "ko";
  }
}

export function storeLanguageMode(
  mode: LanguageMode,
  storage: Pick<Storage, "setItem"> | null | undefined = browserStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
  }
}

let currentMode: LanguageMode = readLanguageMode();
let currentLanguage: ResolvedLanguage = resolveLanguage(currentMode);
let englishMessages: Readonly<Record<string, string>> | null = MESSAGES;

export function installEnglishDictionary(
  messages: Readonly<Record<string, string>>,
): void {
  englishMessages = messages;
}

export function unloadEnglishDictionary(): void {
  englishMessages = null;
}

export function ensureEnglishDictionary(): Promise<void> {
  if (!englishMessages) {
    englishMessages = MESSAGES;
    if (resolveLanguage(currentMode) === "en" && currentLanguage !== "en") {
      currentLanguage = "en";
      applyDocumentLanguage("en");
      for (const listener of listeners) listener();
    }
  }
  return Promise.resolve();
}

function applyDocumentLanguage(language: ResolvedLanguage): void {
  if (typeof document !== "undefined") document.documentElement.lang = language;
}

export function getLanguageMode(): LanguageMode {
  return currentMode;
}

export function getLanguage(): ResolvedLanguage {
  return currentLanguage;
}

export function setLanguageMode(mode: LanguageMode): ResolvedLanguage {
  currentMode = mode;
  storeLanguageMode(mode);
  if (!englishMessages) englishMessages = MESSAGES;
  currentLanguage = resolveLanguage(mode);
  applyDocumentLanguage(currentLanguage);
  for (const listener of listeners) listener();
  return currentLanguage;
}

export function initializeLanguage(): void {
  currentMode = readLanguageMode();
  currentLanguage = resolveLanguage(currentMode);
  applyDocumentLanguage(currentLanguage);
  if (currentLanguage === "en") void ensureEnglishDictionary();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLanguageMode(): LanguageMode {
  return useSyncExternalStore(subscribe, getLanguageMode, getLanguageMode);
}

export function useLanguage(): ResolvedLanguage {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}

function interpolate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

function englishTemplate(key: string): string {
  return englishMessages?.[key] ?? key;
}

function translate(key: string, params?: Readonly<Record<string, string | number>>): string {
  const template = currentLanguage === "en" ? englishTemplate(key) : key;
  return interpolate(template, params);
}

export function t(
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string;
export function t(
  strings: TemplateStringsArray,
  ...values: unknown[]
): string;
export function t(
  first: string | TemplateStringsArray,
  second?: Readonly<Record<string, string | number>> | unknown,
  ...rest: unknown[]
): string {
  if (typeof first === "string") {
    return translate(first, second as Readonly<Record<string, string | number>> | undefined);
  }
  const values = first.length > 1 ? [second, ...rest] : [];
  const key = first.reduce(
    (result, part, index) =>
      `${result}${part}${index < values.length ? `{${index}}` : ""}`,
    "",
  );
  const params = Object.fromEntries(values.map((value, index) => [String(index), String(value)]));
  const template = currentLanguage === "en" ? englishTemplate(key) : key;
  return template.replace(/\{(\d+)\}/gu, (match, index) => params[index] ?? match);
}

export function locale(): string {
  return currentLanguage === "ko" ? "ko-KR" : "en-US";
}
