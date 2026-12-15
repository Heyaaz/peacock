import { confirm as dialogConfirm } from "@tauri-apps/plugin-dialog";
import { nativeSmokeMode } from "./native-bridge";

export type NativeConfirm = (message: string, detail?: string) => boolean | Promise<boolean>;

let smokeMode: Promise<boolean> | undefined;

export async function nativeConfirm(message: string, detail?: string): Promise<boolean> {
  const text = detail ? `${message}\n\n${detail}` : message;
  smokeMode ??= nativeSmokeMode();
  if (await smokeMode) {
    const target = globalThis as { peacockSmokeConfirmations?: string[] };
    (target.peacockSmokeConfirmations ??= []).push(text);
    return true;
  }
  return (await dialogConfirm(text, { title: "Peacock", kind: "warning" })) === true;
}

export async function confirmed(ask: NativeConfirm, message: string, detail?: string): Promise<boolean> {
  return (await ask(message, detail)) === true;
}
