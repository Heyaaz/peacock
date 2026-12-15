import { getCurrentWindow } from "@tauri-apps/api/window";

if (getCurrentWindow().label === "quick-input") {
  const { mountQuickWindow } = await import("./native/quick-window");
  await mountQuickWindow();
} else {
  await import("./native-main");
}
