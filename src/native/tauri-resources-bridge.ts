import { invoke } from "@tauri-apps/api/core";
import {
  parseResourceSnapshot,
  type ResourceSnapshot,
  type ResourceStopPrompt,
  type ResourceStopTarget,
  type ResourcesDesktopBridge,
} from "../../shared/resource-usage";
import { parseNativeError } from "./native-bridge";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";

type InvokeNative = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface TauriResourcesDeps {
  invokeNative?: InvokeNative;
  confirm?: NativeConfirm;
}

function stopCommand(target: ResourceStopTarget): { command: string; args: Record<string, unknown> } {
  switch (target.kind) {
    case "omp":
      return { command: "native_stop", args: { sessionId: target.id } };
    case "terminal":
      return { command: "terminal_kill", args: { id: target.id } };
    case "acp":
      return { command: "native_acp_stop", args: { id: target.id } };
  }
}

export function createTauriResourcesBridge(deps: TauriResourcesDeps = {}): ResourcesDesktopBridge {
  const invokeNative: InvokeNative = deps.invokeNative ?? invoke;
  const ask = deps.confirm ?? nativeConfirm;
  return {
    async snapshot(): Promise<ResourceSnapshot> {
      let raw: unknown;
      try {
        raw = await invokeNative<unknown>("native_resource_snapshot");
      } catch (error) {
        throw parseNativeError(error);
      }
      return parseResourceSnapshot(raw);
    },
    async stopSession(target: ResourceStopTarget, prompt: ResourceStopPrompt): Promise<boolean> {
      if (!(await confirmed(ask, prompt.message, prompt.detail))) return false;
      const { command, args } = stopCommand(target);
      try {
        await invokeNative<unknown>(command, args);
      } catch (error) {
        throw parseNativeError(error);
      }
      return true;
    },
  };
}
