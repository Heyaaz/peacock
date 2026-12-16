export type ThemeMode = "dark" | "light" | "system" | "frost" | "midnight";
export type ResolvedTheme = "dark" | "light";

const STORAGE_KEY = "gajae:theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === "dark" || value === "light" || value === "system" || value === "frost" || value === "midnight";
}

export function readStoredTheme(
  storage: Pick<Storage, "getItem"> | null | undefined =
    typeof window === "undefined" ? null : window.localStorage,
): ThemeMode {
  try {
    const stored = storage?.getItem(STORAGE_KEY);
    return isThemeMode(stored) ? stored : "dark";
  } catch {
    return "dark";
  }
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === "system") return prefersDark ? "dark" : "light";
  if (mode === "frost") return "light";
  if (mode === "midnight") return "dark";
  return mode;
}

function systemPrefersDark(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(DARK_QUERY).matches
  );
}

let stopSystemListener: (() => void) | undefined;

export function applyThemeMode(
  mode: ThemeMode,
  root: HTMLElement | null =
    typeof document === "undefined" ? null : document.documentElement,
): ResolvedTheme {
  stopSystemListener?.();
  stopSystemListener = undefined;

  const paint = (): ResolvedTheme => {
    const resolved = resolveTheme(mode, systemPrefersDark());
    if (root) {
      root.dataset.theme = resolved;
      if (mode === "frost" || mode === "midnight") root.dataset.palette = mode;
      else delete root.dataset.palette;
      root.style.colorScheme = resolved;
    }
    return resolved;
  };

  const resolved = paint();
  if (mode !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function")
    return resolved;

  const media = window.matchMedia(DARK_QUERY);
  const onChange = (): void => {
    paint();
  };
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    stopSystemListener = () => media.removeEventListener("change", onChange);
  } else {
    media.addListener(onChange);
    stopSystemListener = () => media.removeListener(onChange);
  }
  return resolved;
}

export function storeTheme(
  mode: ThemeMode,
  storage: Pick<Storage, "setItem"> | null | undefined =
    typeof window === "undefined" ? null : window.localStorage,
): void {
  try {
    storage?.setItem(STORAGE_KEY, mode);
  } catch {
  }
}

export function setThemeMode(mode: ThemeMode): ResolvedTheme {
  storeTheme(mode);
  return applyThemeMode(mode);
}

export function initializeTheme(): void {
  applyThemeMode(readStoredTheme());
  if (typeof document !== "undefined") document.documentElement.dataset.layout = "compact";
}
