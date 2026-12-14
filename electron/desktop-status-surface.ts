import {
  app,
  Menu,
  nativeImage,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";
import type { DesktopStatusSurface, StatusMenuEntry } from "./desktop-status.js";

export interface ElectronStatusSurfaceOptions {
  iconPath: string;
  openSession(sessionId: string): void;
  openApp(): void;
}

export function electronStatusSurface(
  options: ElectronStatusSurfaceOptions,
): DesktopStatusSurface {
  let tray: Tray | null = null;
  let icon: NativeImage | undefined;
  return {
    setTray(model) {
      if (!model) {
        tray?.destroy();
        tray = null;
        return;
      }
      icon ??= menuBarIcon(options.iconPath);
      tray ??= new Tray(icon);
      tray.setTitle(model.title || (icon.isEmpty() ? "Peacock" : ""));
      tray.setToolTip(model.tooltip);
      tray.setContextMenu(
        Menu.buildFromTemplate(model.menu.map((entry) => menuItem(entry, options))),
      );
    },
    setBadge(badge) {
      app.dock?.setBadge(badge);
    },
  };
}

function menuItem(
  entry: StatusMenuEntry,
  options: ElectronStatusSurfaceOptions,
): MenuItemConstructorOptions {
  switch (entry.kind) {
    case "heading":
      return { label: entry.label, enabled: false };
    case "session":
      return { label: entry.label, click: () => options.openSession(entry.sessionId) };
    case "separator":
      return { type: "separator" };
    case "open-app":
      return { label: entry.label, click: () => options.openApp() };
  }
}

export function menuBarIcon(iconPath: string): NativeImage {
  const image = nativeImage.createFromPath(iconPath);
  if (!image.isEmpty()) image.setTemplateImage(true);
  return image;
}
