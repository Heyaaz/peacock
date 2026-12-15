import { describe, expect, it, vi } from "vitest";
import { nextAutomationRun, validateAutomationInput } from "../../shared/automation-input";
import { createTauriAutomationsBridge } from "./tauri-automations-bridge";

describe("createTauriAutomationsBridge", () => {
  it("creates a complete scheduled automation and delegates to native", async () => {
    const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === "native_automation_create") return args?.item;
      return null;
    });
    const bridge = createTauriAutomationsBridge({
      invokeNative: invokeNative as never,
      now: () => new Date("2026-12-15T08:00:00.000Z"),
      newId: () => "automation-1",
    });
    const input = validateAutomationInput({
      name: "Daily review",
      prompt: "Review",
      workspace: "/tmp/project",
      enabled: true,
      worktree: false,
      schedule: { kind: "daily", time: "09:00" },
      maxSteps: 20,
    });
    const created = await bridge.create(input);
    expect(created.id).toBe("automation-1");
    expect(created.createdAt).toBe("2026-12-15T08:00:00.000Z");
    expect(created.nextRunAt).toBe(nextAutomationRun(input.schedule, new Date("2026-12-15T08:00:00.000Z")));
    expect(invokeNative).toHaveBeenCalledWith("native_automation_create", {
      item: expect.objectContaining({ id: "automation-1", name: "Daily review" }),
    });
  });

  it("rejects invalid input and updates enabled state through native", async () => {
    const existing = {
      id: "automation-1",
      name: "Daily",
      prompt: "Review",
      workspace: "/tmp/project",
      schedule: { kind: "daily", time: "09:00" },
      enabled: true,
      worktree: false,
      createdAt: "2026-12-15T07:00:00.000Z",
      updatedAt: "2026-12-15T07:00:00.000Z",
      nextRunAt: "2026-12-15T09:00:00.000Z",
    };
    const invokeNative = vi.fn(async (command: string, args: Record<string, unknown>) => {
      if (command === "native_automation_set_enabled")
        return {
          ...existing,
          enabled: args.enabled,
          nextRunAt:
            args.enabled === true
              ? nextAutomationRun(
                  existing.schedule as never,
                  new Date("2026-12-15T10:00:00.000Z"),
                )
              : null,
          updatedAt: "2026-12-15T10:00:00.000Z",
        };
      return null;
    });
    const bridge = createTauriAutomationsBridge({
      invokeNative: invokeNative as never,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    await expect(bridge.create(null as never)).rejects.toThrow("automation input must be an object");
    const disabled = await bridge.updateEnabled("automation-1", false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.nextRunAt).toBeNull();
    expect(invokeNative).toHaveBeenCalledWith("native_automation_set_enabled", {
      id: "automation-1",
      enabled: false,
    });
  });
});
