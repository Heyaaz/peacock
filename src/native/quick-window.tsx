import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { QuickInput } from "../app/quick-input";
import {
  ensureEnglishDictionary,
  getLanguage,
  initializeLanguage,
  isLanguageMode,
  setLanguageMode,
  useLanguage,
} from "../i18n";
import { initializeTheme } from "../theme";
import { installQuickWindowDrag } from "./quick-window-drag";
import { createTauriQuickInputBridge } from "./tauri-quick-input-bridge";
import "../index.css";

function QuickInputRoot({ bridge }: { bridge: ReturnType<typeof createTauriQuickInputBridge> }) {
  useLanguage();
  return <QuickInput bridge={bridge} />;
}

export async function mountQuickWindow(container?: HTMLElement | null): Promise<void> {
  const mount = container ?? document.getElementById("root");
  if (!mount) throw new Error("Application mount is missing");
  initializeLanguage();
  const applyLanguage = async (value: unknown): Promise<void> => {
    if (!isLanguageMode(value)) return;
    setLanguageMode(value);
    if (getLanguage() === "en") await ensureEnglishDictionary();
  };
  const raw = await invoke<unknown>("native_quick_state", {}).catch(() => undefined);
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  await applyLanguage(record.language);
  void listen<string>("native:language", (event) => {
    void applyLanguage(event.payload);
  }).catch(() => undefined);
  initializeTheme();
  installQuickWindowDrag(document, () => getCurrentWindow().startDragging());
  const bridge = createTauriQuickInputBridge({ projects: () => [] });
  createRoot(mount).render(
    <StrictMode>
      <QuickInputRoot bridge={bridge} />
    </StrictMode>,
  );
}
