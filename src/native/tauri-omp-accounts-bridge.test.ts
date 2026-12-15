import { describe, expect, it } from "vitest";
import { createTauriOmpAccountsBridge } from "./tauri-omp-accounts-bridge";

describe("createTauriOmpAccountsBridge", () => {
  it("lists OMP login providers through the dedicated native session", async () => {
    const started: unknown[] = [];
    const bridge = createTauriOmpAccountsBridge({
      openExternal: async () => undefined,
      invokeNative: (async (command: string, args?: unknown) => {
        if (command === "native_start") started.push(args);
        return null;
      }) as never,
      listenEvents: async () => () => undefined,
      callRpc: (async (_sessionId: string, frame: { type: string }) => {
        expect(frame.type).toBe("get_login_providers");
        return {
          success: true,
          data: {
            providers: [
              { id: "anthropic", name: "Anthropic", authenticated: true },
            ],
          },
        };
      }) as never,
      stopSession: async () => undefined,
    });
    expect(await bridge.listProviders()).toEqual([
      { id: "anthropic", name: "Anthropic", available: true, authenticated: true },
    ]);
    expect(started[0]).toMatchObject({ sessionId: "__omp_accounts__", noSession: true });
  });

  it("asks before signing an account out and leaves it alone when declined", async () => {
    const frames: { type: string }[] = [];
    const asked: [string, string | undefined][] = [];
    let answer = false;
    const bridge = createTauriOmpAccountsBridge({
      openExternal: async () => undefined,
      invokeNative: (async () => null) as never,
      listenEvents: async () => () => undefined,
      callRpc: (async (_sessionId: string, frame: { type: string }) => {
        frames.push(frame);
        return { success: true, data: {} };
      }) as never,
      stopSession: async () => undefined,
      confirm: async (message, detail) => {
        asked.push([message, detail]);
        return answer;
      },
    });
    await expect(bridge.logout("anthropic", 3)).rejects.toThrow("Operation cancelled");
    expect(frames).toEqual([]);
    expect(asked).toEqual([["omp에서 이 계정을 로그아웃할까요?", "anthropic · omp가 저장한 자격 증명을 지웁니다."]]);
    answer = true;
    await bridge.logout("anthropic", 3);
    expect(frames).toEqual([{ type: "logout", providerId: "anthropic", credentialId: 3 }]);
    await expect(bridge.logout("anthropic", 1.5)).rejects.toThrow("Credential ID must be an integer");
    expect(asked).toHaveLength(2);
  });
});
