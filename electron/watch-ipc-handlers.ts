import { ipcMain } from "electron";
import { WATCH_IPC } from "../shared/watch-ipc.js";
import type { IpcSecurity } from "./ipc-security.js";
import {
  validateFindingIds,
  validatePullWatchInput,
  validateWatchFeedback,
  validateDigestCadence,
  validateWatchDelivery,
  validateWatchId,
  validateWatchMute,
  validateWatchOptions,
} from "./watch-service.js";
import type { WatchService } from "./watch-service.js";

/**
 * The watch channels. Every one reads GitHub or changes the app's own watch files, never GitHub, so
 * none asks the person to confirm: starting a watch is the button they pressed. Each payload is
 * checked here before the service sees it.
 */
export function registerWatchIpcHandlers(service: WatchService, security: IpcSecurity): () => void {
  ipcMain.handle(WATCH_IPC.read, security.guarded(() => service.read()));
  ipcMain.handle(
    WATCH_IPC.create,
    security.guarded((_event, input: unknown) => service.create(validatePullWatchInput(input))),
  );
  ipcMain.handle(
    WATCH_IPC.remove,
    security.guarded((_event, id: unknown) => service.remove(validateWatchId(id))),
  );
  ipcMain.handle(
    WATCH_IPC.resume,
    security.guarded((_event, id: unknown) => service.resume(validateWatchId(id))),
  );
  ipcMain.handle(
    WATCH_IPC.setOptions,
    security.guarded((_event, id: unknown, options: unknown) =>
      service.setOptions(validateWatchId(id), validateWatchOptions(options)),
    ),
  );
  ipcMain.handle(
    WATCH_IPC.unmute,
    security.guarded((_event, id: unknown, mute: unknown) =>
      service.unmute(validateWatchId(id), validateWatchMute(mute)),
    ),
  );
  ipcMain.handle(
    WATCH_IPC.setEnabled,
    security.guarded((_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") throw new Error("invalid watch switch");
      return service.setEnabled(enabled);
    }),
  );
  ipcMain.handle(
    WATCH_IPC.setDelivery,
    security.guarded((_event, id: unknown, delivery: unknown) =>
      service.setDelivery(validateWatchId(id), validateWatchDelivery(delivery)),
    ),
  );
  ipcMain.handle(
    WATCH_IPC.setDigestCadence,
    security.guarded((_event, cadence: unknown) => service.setDigestCadence(validateDigestCadence(cadence))),
  );
  ipcMain.handle(
    WATCH_IPC.markSeen,
    security.guarded((_event, ids: unknown) => service.markSeen(validateFindingIds(ids))),
  );
  ipcMain.handle(
    WATCH_IPC.feedback,
    security.guarded((_event, input: unknown) => service.feedback(validateWatchFeedback(input))),
  );
  ipcMain.handle(
    WATCH_IPC.dismiss,
    security.guarded((_event, id: unknown) => service.dismiss(validateWatchId(id))),
  );
  return () => {
    for (const channel of Object.values(WATCH_IPC)) if (channel !== WATCH_IPC.changed) ipcMain.removeHandler(channel);
  };
}
