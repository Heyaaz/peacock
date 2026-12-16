import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { ConfirmDialog } from "../app/confirm-dialog";
import { ensureEnglishDictionary, getLanguage, initializeLanguage } from "../i18n";
import { initializeTheme } from "../theme";
import "../index.css";

interface PendingConfirm {
  message: string;
  detail?: string | null;
}

function ConfirmOverlay({ pending }: { pending: PendingConfirm }) {
  const [answered, setAnswered] = useState(false);
  if (answered) return null;
  const answer = (confirmed: boolean) => {
    setAnswered(true);
    void invoke("native_confirm_dialog_answer", { confirmed }).catch(() => undefined);
  };
  return <ConfirmDialog message={pending.message} detail={pending.detail ?? undefined} onAnswer={answer} />;
}

export async function mountConfirmOverlay(container?: HTMLElement | null): Promise<void> {
  const mount = container ?? document.getElementById("root");
  if (!mount) throw new Error("Application mount is missing");
  document.documentElement.classList.add("confirm-overlay");
  initializeLanguage();
  if (getLanguage() === "en") await ensureEnglishDictionary();
  initializeTheme();
  const pending = await invoke<PendingConfirm>("native_confirm_dialog_state");
  createRoot(mount).render(
    <StrictMode>
      <ConfirmOverlay pending={pending} />
    </StrictMode>,
  );
}
