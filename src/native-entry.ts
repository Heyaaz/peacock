import "./renamed-storage";
import { getCurrentWebview } from "@tauri-apps/api/webview";

const label = getCurrentWebview().label;
if (label === "quick-input") {
  const { mountQuickWindow } = await import("./native/quick-window");
  await mountQuickWindow();
} else if (label === "confirm-dialog") {
  const { mountConfirmOverlay } = await import("./native/confirm-overlay");
  await mountConfirmOverlay();
} else {
  await import("./native-main");
}
