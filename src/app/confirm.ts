import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ConfirmDialog } from "./confirm-dialog";

export function showConfirmDialog(message: string, detail?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    let settled = false;
    const onAnswer = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      root.unmount();
      host.remove();
      previous?.focus();
      resolve(confirmed);
    };
    root.render(createElement(ConfirmDialog, { message, detail, onAnswer }));
  });
}

export async function confirmChoice(message: string, detail?: string): Promise<boolean> {
  const settings = typeof window === "undefined" ? undefined : window.agentControlDesktop?.settings;
  if (!settings) return showConfirmDialog(message, detail);
  return settings.confirm(message, detail);
}
