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
});
