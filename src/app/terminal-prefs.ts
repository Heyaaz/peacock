import { useEffect, useState } from "react";
import type { ITheme } from "@xterm/xterm";
import type { TerminalThemeColors } from "@wterm/core";
import type { ResolvedTheme } from "../theme";

export type TerminalThemePresetId =
  | "auto"
  | "ghostty-dark"
  | "peacock-light"
  | "frost"
  | "midnight"
  | "tokyo-night"
  | "solarized-dark"
  | "solarized-light";

/** The app palette layered over its resolved light/dark theme. */
export type TerminalAppPalette = "frost" | "midnight";

export interface TerminalAppearancePrefs {
  themePreset: TerminalThemePresetId;
  fontSize: number;
  lineHeight: number;
  padding: number;
}

export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 24;
export const TERMINAL_LINE_HEIGHT_MIN = 1.0;
export const TERMINAL_LINE_HEIGHT_MAX = 1.6;
export const TERMINAL_PADDING_MIN = 2;
export const TERMINAL_PADDING_MAX = 16;

export const DEFAULT_TERMINAL_APPEARANCE: Readonly<TerminalAppearancePrefs> = {
  themePreset: "auto",
  fontSize: 14,
  lineHeight: 1.15,
  padding: 8,
};

export interface TerminalThemePreset {
  id: Exclude<TerminalThemePresetId, "auto">;
  label: string;
  isLight: boolean;
  background: string;
  foreground: string;
  xterm: ITheme;
  ghostty: TerminalThemeColors;
}

function hexToNumber(hex: string): number {
  return Number.parseInt(hex.replace(/^#/u, ""), 16);
}

function buildPreset(spec: {
  id: Exclude<TerminalThemePresetId, "auto">;
  label: string;
  isLight: boolean;
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  selectionForeground: string;
  palette: readonly [
    string, string, string, string, string, string, string, string,
    string, string, string, string, string, string, string, string,
  ];
}): TerminalThemePreset {
  const [
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
  ] = spec.palette;
  const scrollbar = spec.isLight
    ? {
        scrollbarSliderBackground: "rgba(15, 23, 42, 0.16)",
        scrollbarSliderHoverBackground: "rgba(15, 23, 42, 0.28)",
        scrollbarSliderActiveBackground: "rgba(15, 23, 42, 0.36)",
      }
    : {
        scrollbarSliderBackground: "rgba(255, 255, 255, 0.16)",
        scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.28)",
        scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.36)",
      };
  return {
    id: spec.id,
    label: spec.label,
    isLight: spec.isLight,
    background: spec.background,
    foreground: spec.foreground,
    xterm: {
      background: spec.background,
      foreground: spec.foreground,
      cursor: spec.cursor,
      cursorAccent: spec.background,
      selectionBackground: spec.selectionBackground,
      selectionForeground: spec.selectionForeground,
      black,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white,
      brightBlack,
      brightRed,
      brightGreen,
      brightYellow,
      brightBlue,
      brightMagenta,
      brightCyan,
      brightWhite,
      ...scrollbar,
    },
    ghostty: {
      foreground: hexToNumber(spec.foreground),
      background: hexToNumber(spec.background),
      cursor: hexToNumber(spec.cursor),
      palette: spec.palette.map(hexToNumber),
    },
  };
}

export const TERMINAL_THEME_PRESETS: Record<Exclude<TerminalThemePresetId, "auto">, TerminalThemePreset> = {
  "ghostty-dark": buildPreset({
    id: "ghostty-dark",
    label: "Ghostty Dark",
    isLight: false,
    background: "#282c34",
    foreground: "#ffffff",
    cursor: "#ffffff",
    selectionBackground: "#ffffff",
    selectionForeground: "#282c34",
    palette: [
      "#1d1f21", "#cc6666", "#b5bd68", "#f0c674", "#81a2be", "#b294bb", "#8abeb7", "#c5c8c6",
      "#666666", "#d54e53", "#b9ca4a", "#e7c547", "#7aa6da", "#c397d8", "#70c0b1", "#eaeaea",
    ],
  }),
  "peacock-light": buildPreset({
    id: "peacock-light",
    label: "Peacock Light",
    isLight: true,
    background: "#f7f8fa",
    foreground: "#1e232a",
    cursor: "#b8470a",
    selectionBackground: "#dbe7f6",
    selectionForeground: "#1e232a",
    palette: [
      "#1e232a", "#c93b3b", "#2d7d46", "#9a6700", "#2563eb", "#7c3aed", "#0e7490", "#64748b",
      "#475569", "#dc2626", "#16a34a", "#b45309", "#1d4ed8", "#9333ea", "#0891b2", "#0f172a",
    ],
  }),
  frost: buildPreset({
    id: "frost",
    label: "Frost",
    isLight: true,
    background: "#f3fafc",
    foreground: "#263e49",
    cursor: "#096f79",
    selectionBackground: "#d7e9ee",
    selectionForeground: "#263e49",
    palette: [
      "#263e49", "#c23b3b", "#197453", "#86540c", "#2f6fbe", "#7c3aed", "#096f79", "#d7e9ee",
      "#526b76", "#dc2626", "#15803d", "#a16207", "#1d4ed8", "#9333ea", "#0e7490", "#ffffff",
    ],
  }),
  midnight: buildPreset({
    id: "midnight",
    label: "Midnight",
    isLight: false,
    background: "#10181e",
    foreground: "#e1edf1",
    cursor: "#56c8c1",
    selectionBackground: "#2b414d",
    selectionForeground: "#e1edf1",
    palette: [
      "#152129", "#ee7b7b", "#67d6a5", "#e3b36a", "#8ab4ff", "#c4a7e7", "#56c8c1", "#bacdd4",
      "#5f7b86", "#ff9b9b", "#8fe6bd", "#f0cd8f", "#a8c8ff", "#d6b8f2", "#83dbd5", "#f4fafc",
    ],
  }),
  "tokyo-night": buildPreset({
    id: "tokyo-night",
    label: "Tokyo Night",
    isLight: false,
    background: "#1a1b26",
    foreground: "#c0caf5",
    cursor: "#c0caf5",
    selectionBackground: "#33467c",
    selectionForeground: "#c0caf5",
    palette: [
      "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
      "#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
    ],
  }),
  "solarized-dark": buildPreset({
    id: "solarized-dark",
    label: "Solarized Dark",
    isLight: false,
    background: "#002b36",
    foreground: "#839496",
    cursor: "#93a1a1",
    selectionBackground: "#073642",
    selectionForeground: "#93a1a1",
    palette: [
      "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
    ],
  }),
  "solarized-light": buildPreset({
    id: "solarized-light",
    label: "Solarized Light",
    isLight: true,
    background: "#fdf6e3",
    foreground: "#586e75",
    cursor: "#657b83",
    selectionBackground: "#eee8d5",
    selectionForeground: "#073642",
    palette: [
      "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#002b36",
    ],
  }),
};

export const TERMINAL_THEME_OPTIONS: ReadonlyArray<{ id: TerminalThemePresetId; label: string }> = [
  { id: "auto", label: "앱 테마 자동" },
  { id: "ghostty-dark", label: "Ghostty Dark" },
  { id: "peacock-light", label: "Peacock Light" },
  { id: "frost", label: "Frost" },
  { id: "midnight", label: "Midnight" },
  { id: "tokyo-night", label: "Tokyo Night" },
  { id: "solarized-dark", label: "Solarized Dark" },
  { id: "solarized-light", label: "Solarized Light" },
];

const STORAGE_KEY = "peacock.terminalAppearance";
const EVENT_NAME = "peacock:terminal-appearance-change";

function isThemePresetId(value: unknown): value is TerminalThemePresetId {
  return (
    value === "auto" ||
    value === "ghostty-dark" ||
    value === "peacock-light" ||
    value === "frost" ||
    value === "midnight" ||
    value === "tokyo-night" ||
    value === "solarized-dark" ||
    value === "solarized-light"
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function sanitizeTerminalAppearance(raw: unknown): TerminalAppearancePrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TERMINAL_APPEARANCE };
  const record = raw as Record<string, unknown>;
  const themePreset = isThemePresetId(record.themePreset)
    ? record.themePreset
    : DEFAULT_TERMINAL_APPEARANCE.themePreset;
  const fontSize =
    typeof record.fontSize === "number" && Number.isFinite(record.fontSize)
      ? Math.round(clamp(record.fontSize, TERMINAL_FONT_SIZE_MIN, TERMINAL_FONT_SIZE_MAX))
      : DEFAULT_TERMINAL_APPEARANCE.fontSize;
  const lineHeight =
    typeof record.lineHeight === "number" && Number.isFinite(record.lineHeight)
      ? Math.round(clamp(record.lineHeight, TERMINAL_LINE_HEIGHT_MIN, TERMINAL_LINE_HEIGHT_MAX) * 100) / 100
      : DEFAULT_TERMINAL_APPEARANCE.lineHeight;
  const padding =
    typeof record.padding === "number" && Number.isFinite(record.padding)
      ? Math.round(clamp(record.padding, TERMINAL_PADDING_MIN, TERMINAL_PADDING_MAX))
      : DEFAULT_TERMINAL_APPEARANCE.padding;
  return { themePreset, fontSize, lineHeight, padding };
}

export function readTerminalAppearance(): TerminalAppearancePrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TERMINAL_APPEARANCE };
    return sanitizeTerminalAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_TERMINAL_APPEARANCE };
  }
}

export function writeTerminalAppearance(next: Partial<TerminalAppearancePrefs>): TerminalAppearancePrefs {
  const merged = sanitizeTerminalAppearance({ ...readTerminalAppearance(), ...next });
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: merged }));
  } catch {
    // ignore storage errors
  }
  return merged;
}

export function adjustTerminalFontSize(delta: number): TerminalAppearancePrefs {
  const current = readTerminalAppearance();
  return writeTerminalAppearance({ fontSize: current.fontSize + delta });
}

export function resetTerminalFontSize(): TerminalAppearancePrefs {
  return writeTerminalAppearance({ fontSize: DEFAULT_TERMINAL_APPEARANCE.fontSize });
}

export function currentDocumentTheme(): ResolvedTheme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function currentDocumentPalette(): TerminalAppPalette | undefined {
  if (typeof document === "undefined") return undefined;
  const palette = document.documentElement.dataset.palette;
  return palette === "frost" || palette === "midnight" ? palette : undefined;
}

export function resolveTerminalTheme(
  presetId: TerminalThemePresetId,
  appTheme: ResolvedTheme = currentDocumentTheme(),
  appPalette: TerminalAppPalette | null | undefined = currentDocumentPalette(),
): TerminalThemePreset {
  if (presetId === "auto") {
    if (appPalette) return TERMINAL_THEME_PRESETS[appPalette];
    return appTheme === "light"
      ? TERMINAL_THEME_PRESETS["peacock-light"]
      : TERMINAL_THEME_PRESETS["ghostty-dark"];
  }
  return TERMINAL_THEME_PRESETS[presetId];
}

export function useTerminalAppearance(): [
  TerminalAppearancePrefs,
  (patch: Partial<TerminalAppearancePrefs>) => void,
] {
  const [prefs, setPrefs] = useState<TerminalAppearancePrefs>(() => readTerminalAppearance());
  useEffect(() => {
    const handler = (event: Event): void => {
      const custom = event as CustomEvent<TerminalAppearancePrefs>;
      setPrefs(sanitizeTerminalAppearance(custom.detail));
    };
    window.addEventListener(EVENT_NAME, handler);
    return () => window.removeEventListener(EVENT_NAME, handler);
  }, []);
  const update = (patch: Partial<TerminalAppearancePrefs>): void => {
    const saved = writeTerminalAppearance(patch);
    setPrefs(saved);
  };
  return [prefs, update];
}

/** Tracks the resolved terminal theme, updating live when app light/dark theme or preset changes. */
export function useResolvedTerminalTheme(presetId: TerminalThemePresetId): TerminalThemePreset {
  const [appTheme, setAppTheme] = useState<ResolvedTheme>(() => currentDocumentTheme());
  const [appPalette, setAppPalette] = useState<TerminalAppPalette | undefined>(() => currentDocumentPalette());
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const target = document.documentElement;
    const observer = new MutationObserver(() => {
      setAppTheme(currentDocumentTheme());
      setAppPalette(currentDocumentPalette());
    });
    observer.observe(target, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
    return () => observer.disconnect();
  }, []);
  return resolveTerminalTheme(presetId, appTheme, appPalette);
}
