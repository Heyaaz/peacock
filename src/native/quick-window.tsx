import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { QuickInput } from "../app/quick-input";
import {
  ensureEnglishDictionary,
  getLanguage,
  initializeLanguage,
  isLanguageMode,
  setLanguageMode,
} from "../i18n";
import { initializeTheme } from "../theme";
import { installQuickWindowDrag } from "./quick-window-drag";
import { createTauriQuickInputBridge } from "./tauri-quick-input-bridge";
import "../index.css";

export async function mountQuickWindow(container?: HTMLElement | null): Promise<void> {
  const mount = container ?? document.getElementById("root");
  if (!mount) throw new Error("Application mount is missing");
  initializeLanguage();
  const raw = await invoke<unknown>("native_quick_state", {}).catch(() => undefined);
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (isLanguageMode(record.language)) setLanguageMode(record.language);
  if (getLanguage() === "en") await ensureEnglishDictionary();
  initializeTheme();
  installQuickWindowDrag(document, () => getCurrentWindow().startDragging());
  const bridge = createTauriQuickInputBridge({ projects: () => [] });
  createRoot(mount).render(
    <StrictMode>
      <QuickInput bridge={bridge} />
    </StrictMode>,
  );
}
