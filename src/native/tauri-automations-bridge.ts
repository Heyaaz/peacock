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
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";

export interface TauriAutomationsOptions {
  invokeNative?: typeof invoke;
  confirm?: NativeConfirm;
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
  const ask = options.confirm ?? nativeConfirm;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());

  const call = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await invokeNative<T>(command, args);
    } catch (error) {
      throw parseNativeError(error);
    }
  };

  const list = async (): Promise<Automation[]> => {
    const raw = await call<unknown>("native_automation_list");
    return Array.isArray(raw) ? raw.map(asAutomation) : [];
  };

  const nameOf = async (id: string): Promise<string | undefined> =>
    (await list()).find((automation) => automation.id === id)?.name;

  const authorize = async (message: string, detail: string | undefined): Promise<void> => {
    if (!(await confirmed(ask, message, detail))) throw new Error("Operation cancelled");
  };

  return {
    list,
    async create(value: AutomationInput) {
      const input = validateAutomationInput(value);
      await authorize("자동화를 만들까요?", input.name);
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
      await authorize(enabled ? "자동화를 켤까요?" : "자동화를 끌까요?", await nameOf(id));
      const saved = await call<unknown>("native_automation_set_enabled", {
        id,
        enabled,
      });
      return asAutomation(saved);
    },
    async delete(id: string) {
      if (typeof id !== "string" || !id) throw new Error("invalid automation id");
      await authorize("자동화를 삭제할까요? 되돌릴 수 없습니다.", await nameOf(id));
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
      await authorize("자동화를 지금 실행할까요?", await nameOf(id));
      const raw = await call<unknown>("native_automation_run_now", { id });
      return asRun(raw);
    },
  };
}
