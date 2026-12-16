import { invoke } from "@tauri-apps/api/core";
import { nativeSmokeMode } from "./native-bridge";

export type NativeConfirm = (message: string, detail?: string) => boolean | Promise<boolean>;

let smokeMode: Promise<boolean> | undefined;

export async function nativeConfirm(message: string, detail?: string): Promise<boolean> {
  smokeMode ??= nativeSmokeMode();
  if (await smokeMode) {
    const target = globalThis as { peacockSmokeConfirmations?: string[] };
    (target.peacockSmokeConfirmations ??= []).push(detail ? `${message}\n\n${detail}` : message);
    return true;
  }
  try {
    return (
      (await invoke<boolean>("native_confirm_destructive", {
        message,
        detail: detail ?? null,
      })) === true
    );
  } catch {
    return false;
  }
}

export async function confirmed(ask: NativeConfirm, message: string, detail?: string): Promise<boolean> {
  return (await ask(message, detail)) === true;
}
