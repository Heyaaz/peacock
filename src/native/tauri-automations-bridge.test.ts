import { describe, expect, it, vi } from "vitest";
import { nextAutomationRun, validateAutomationInput } from "../../shared/automation-input";
import { createTauriAutomationsBridge } from "./tauri-automations-bridge";

describe("createTauriAutomationsBridge", () => {
  it("creates a complete scheduled automation and delegates to native", async () => {
    const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === "native_automation_create") return args?.item;
      return null;
    });
    const confirm = vi.fn(async () => true);
    const bridge = createTauriAutomationsBridge({
      invokeNative: invokeNative as never,
      confirm,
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
    expect(confirm).toHaveBeenCalledWith("자동화를 만들까요?", "Daily review");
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
      if (command === "native_automation_list") return [existing];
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
      confirm: async () => true,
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

  describe("confirmation before changing anything", () => {
    const existing = {
      id: "automation-1",
      name: "Daily review",
      prompt: "Review",
      workspace: "/tmp/project",
      schedule: { kind: "daily", time: "09:00" },
      enabled: true,
      worktree: false,
      createdAt: "2026-12-15T07:00:00.000Z",
      updatedAt: "2026-12-15T07:00:00.000Z",
      nextRunAt: "2026-12-15T09:00:00.000Z",
    };

    function setup() {
      const invokeNative = vi.fn(async (command: string, _args?: Record<string, unknown>): Promise<unknown> => {
        if (command === "native_automation_list") return [existing];
        if (command === "native_automation_set_enabled") return { ...existing, enabled: false };
        if (command === "native_automation_run_now") return { id: "run-1", automationId: "automation-1" };
        return null;
      });
      const confirm = vi.fn(async (_message: string, _detail?: string) => true);
      const bridge = createTauriAutomationsBridge({ invokeNative: invokeNative as never, confirm });
      const changes = () =>
        invokeNative.mock.calls.filter(([command]) => command !== "native_automation_list");
      return { bridge, confirm, changes };
    }

    it.each([
      ["turning on", (b: ReturnType<typeof setup>["bridge"]) => b.updateEnabled("automation-1", true), "자동화를 켤까요?"],
      ["turning off", (b: ReturnType<typeof setup>["bridge"]) => b.updateEnabled("automation-1", false), "자동화를 끌까요?"],
      ["deleting", (b: ReturnType<typeof setup>["bridge"]) => b.delete("automation-1"), "자동화를 삭제할까요? 되돌릴 수 없습니다."],
      ["running now", (b: ReturnType<typeof setup>["bridge"]) => b.runNow("automation-1"), "자동화를 지금 실행할까요?"],
    ])("asks before %s using the automation name, and stops when declined", async (_name, act, message) => {
      const declined = setup();
      declined.confirm.mockResolvedValueOnce(false);
      await expect(act(declined.bridge)).rejects.toThrow("Operation cancelled");
      expect(declined.confirm).toHaveBeenCalledWith(message, "Daily review");
      expect(declined.changes()).toEqual([]);
      const accepted = setup();
      await act(accepted.bridge);
      expect(accepted.confirm).toHaveBeenCalledWith(message, "Daily review");
      expect(accepted.changes()).toHaveLength(1);
    });

    it("still asks, without a name, for an automation that is not listed", async () => {
      const { bridge, confirm } = setup();
      await bridge.delete("missing");
      expect(confirm).toHaveBeenCalledWith("자동화를 삭제할까요? 되돌릴 수 없습니다.", undefined);
    });

    it("rejects malformed input before asking", async () => {
      const { bridge, confirm, changes } = setup();
      await expect(bridge.delete("")).rejects.toThrow("invalid automation id");
      await expect(bridge.runNow("")).rejects.toThrow("invalid automation id");
      await expect(bridge.updateEnabled("automation-1", "yes" as never)).rejects.toThrow("invalid input");
      expect(confirm).not.toHaveBeenCalled();
      expect(changes()).toEqual([]);
    });
  });
});
