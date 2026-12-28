import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function source(file: string): string {
  return readFileSync(path.join(import.meta.dirname, file), "utf8");
}

function staticImports(text: string): string[] {
  return [
    ...text.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm),
  ].map((match) => match[1] ?? "");
}

describe("initial renderer graph", () => {
  it("keeps settings, the repository, and the project list off the shell's static imports", () => {
    const imports = staticImports(source("app/shell.tsx"));
    expect(imports).not.toContain("./settings");
    expect(imports).not.toContain("./repo-view");
    expect(imports).not.toContain("./project-list");
    expect(imports).not.toContain("./remote-access-panel");
    expect(source("app/shell.tsx")).toContain("DeferredSettingsDialog");
    expect(source("app/shell.tsx")).toContain("DeferredRepoView");
    expect(source("app/shell.tsx")).toContain("DeferredProjectList");
  });

  it("loads the mock backend only on demand", () => {
    const main = source("main.tsx");
    expect(staticImports(main)).not.toContain("./backend/mock-agent-backend");
    expect(main).toContain("import('./backend/mock-agent-backend')");
    expect(main).toContain("__GAJAE_INCLUDE_MOCK__");
  });

  it("loads the devices page, and the QR library with it, from its settings tab", () => {
    const settings = source("app/settings.tsx");
    expect(staticImports(settings)).not.toContain("./device-connections-tab");
    expect(staticImports(settings)).not.toContain("./remote-access-panel");
    expect(staticImports(settings)).not.toContain("./mesh-settings-panel");
    expect(settings).toContain('tab === "devices"');
    expect(settings).toContain('import("./device-connections-tab")');
  });

  it("loads the English i18n dictionary lazily instead of statically", () => {
    const i18n = source("i18n.ts");
    expect(staticImports(i18n)).not.toContain("./i18n-messages");
    expect(i18n).toContain('import("./i18n-messages")');
  });

  it("keeps optional desktop bridges and deferred modals off initial static imports", () => {
    const nativeMain = staticImports(source("native-main.tsx"));
    expect(nativeMain).not.toContain("./native/tauri-mesh-bridge");
    expect(nativeMain).not.toContain("./native/local-hc-transport");
    expect(nativeMain).not.toContain("./native/tauri-remote-bridge");
    expect(nativeMain).not.toContain("./native/tauri-browser-bridge");
    expect(nativeMain).not.toContain("./native/tauri-watch-bridge");
    expect(nativeMain).not.toContain("./native/tauri-parallel-bridge");
    expect(nativeMain).not.toContain("./native/tauri-management-bridge");
    expect(nativeMain).not.toContain("./native/tauri-omp-accounts-bridge");
    expect(nativeMain).not.toContain("./native/tauri-automations-bridge");
    expect(nativeMain).not.toContain("./native/tauri-resources-bridge");

    const shell = staticImports(source("app/shell.tsx"));
    expect(shell).not.toContain("./onboarding-view");
    expect(shell).not.toContain("./handoff-dialog");
    expect(shell).not.toContain("./phone-settings-sheet");
    expect(staticImports(source("app/remote.tsx"))).not.toContain("../remote/client");

    const gjcBridge = staticImports(source("native/tauri-gjc-bridge.ts"));
    expect(gjcBridge).not.toContain("./tauri-acp-controller");
    expect(gjcBridge).not.toContain("./acp-native-providers");
    expect(gjcBridge).not.toContain("./tauri-acp-process");
  });
});
