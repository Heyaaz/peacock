import type { ResolvedTheme } from "../theme";

type MermaidApi = typeof import("mermaid").default;

const CACHE_LIMIT = 40;

let mermaidModule: Promise<MermaidApi> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let nextId = 0;
const cache = new Map<string, string>();

function loadMermaid(): Promise<MermaidApi> {
  mermaidModule ??= import("mermaid").then((mod) => mod.default);
  return mermaidModule;
}

function token(style: CSSStyleDeclaration, name: string, fallback: string): string {
  return style.getPropertyValue(name).trim() || fallback;
}

const DARK_CATEGORIES = ["#3b6ea8", "#a8561f", "#2f7d5b", "#7a55a8", "#786510", "#a8433f", "#25777f", "#a04576"];
const LIGHT_CATEGORIES = ["#a9c8ec", "#f5c09a", "#a5d8bf", "#ccb8ec", "#ead98a", "#f2b1ad", "#9fd6dc", "#eeb3d2"];

function categoryVariables(dark: boolean, text: string, separator: string): Record<string, string> {
  const colors = dark ? DARK_CATEGORIES : LIGHT_CATEGORIES;
  const variables: Record<string, string> = {
    pieTitleTextColor: text,
    pieSectionTextColor: text,
    pieLegendTextColor: text,
    pieStrokeColor: separator,
    pieOuterStrokeColor: separator,
    pieOpacity: "1",
  };
  for (let index = 0; index < 12; index += 1) {
    const color = colors[index % colors.length]!;
    variables[`pie${index + 1}`] = color;
    variables[`cScale${index}`] = color;
    variables[`cScaleLabel${index}`] = text;
  }
  colors.forEach((color, index) => {
    variables[`git${index}`] = color;
    variables[`gitBranchLabel${index}`] = text;
    variables[`fillType${index}`] = color;
  });
  return variables;
}

function themeVariables(theme: ResolvedTheme): Record<string, string | boolean> {
  const style = getComputedStyle(document.documentElement);
  const dark = theme === "dark";
  const text = token(style, "--text-primary", dark ? "#f1f1f3" : "#17171a");
  const muted = token(style, "--text-secondary", dark ? "#a6a6ad" : "#56565f");
  const faint = token(style, "--text-tertiary", muted);
  const card = token(style, "--bg-card", dark ? "#212124" : "#f7f7f9");
  const raised = token(style, "--bg-raised", dark ? "#1b1b1e" : "#f3f3f5");
  return {
    ...categoryVariables(dark, text, token(style, "--bg-code", raised)),
    darkMode: dark,
    background: "transparent",
    dropShadow: "none",
    fontFamily: getComputedStyle(document.body).fontFamily,
    fontSize: "14px",
    primaryColor: card,
    primaryTextColor: text,
    primaryBorderColor: faint,
    secondaryColor: raised,
    tertiaryColor: raised,
    lineColor: muted,
    textColor: text,
    mainBkg: card,
    nodeBorder: faint,
    clusterBkg: raised,
    clusterBorder: faint,
    edgeLabelBackground: token(style, "--bg-code", raised),
    titleColor: text,
  };
}

function cacheKey(theme: ResolvedTheme, source: string): string {
  return `${theme}\u0000${source}`;
}

export function cachedDiagram(theme: ResolvedTheme, source: string): string | undefined {
  return cache.get(cacheKey(theme, source));
}

export function renderDiagram(theme: ResolvedTheme, source: string): Promise<string> {
  const key = cacheKey(theme, source);
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const run = async (): Promise<string> => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: "base",
      themeVariables: themeVariables(theme),
    });
    const id = `gajae-mermaid-${nextId++}`;
    try {
      const { svg } = await mermaid.render(id, source);
      cache.set(key, svg);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
      return svg;
    } finally {
      document.getElementById(`d${id}`)?.remove();
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
