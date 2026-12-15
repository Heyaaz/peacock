import { invoke } from "@tauri-apps/api/core";
import type {
  Automation,
  AutomationDesktopBridge,
  AutomationInput,
  AutomationRun,
} from "../../shared/automation-ipc";
import {
  nextAutomationRun,
  validateAutomationInput,
} from "../../shared/automation-input";
import { parseNativeError } from "./native-bridge";

export interface TauriAutomationsOptions {
  invokeNative?: typeof invoke;
  now?: () => Date;
  newId?: () => string;
}

function asAutomation(value: unknown): Automation {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("automation returned an invalid record");
  return value as Automation;
}

function asRun(value: unknown): AutomationRun {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("automation run returned an invalid record");
  return value as AutomationRun;
}

export function createTauriAutomationsBridge(
  options: TauriAutomationsOptions = {},
): AutomationDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());

  const call = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await invokeNative<T>(command, args);
    } catch (error) {
      throw parseNativeError(error);
    }
  };

  return {
    async list() {
      const raw = await call<unknown>("native_automation_list");
      return Array.isArray(raw) ? raw.map(asAutomation) : [];
    },
    async create(value: AutomationInput) {
      const input = validateAutomationInput(value);
      const at = now();
      const atIso = at.toISOString();
      const item: Automation = {
        ...input,
        id: newId(),
        createdAt: atIso,
        updatedAt: atIso,
        nextRunAt: input.enabled ? nextAutomationRun(input.schedule, at) : null,
        consecutiveFailures: 0,
      };
      const saved = await call<unknown>("native_automation_create", { item });
      return asAutomation(saved);
    },
    async updateEnabled(id: string, enabled: boolean) {
      if (typeof id !== "string" || !id || typeof enabled !== "boolean")
        throw new Error("invalid input");
      const saved = await call<unknown>("native_automation_set_enabled", {
        id,
        enabled,
      });
      return asAutomation(saved);
    },
    async delete(id: string) {
      if (typeof id !== "string" || !id) throw new Error("invalid automation id");
      await call<void>("native_automation_delete", { id });
    },
    async listRuns(automationId?: string) {
      const raw = await call<unknown>("native_automation_runs", {
        automationId: automationId ?? null,
      });
      return Array.isArray(raw) ? raw.map(asRun) : [];
    },
    async runNow(id: string) {
      if (typeof id !== "string" || !id) throw new Error("invalid automation id");
      const raw = await call<unknown>("native_automation_run_now", { id });
      return asRun(raw);
    },
  };
}
