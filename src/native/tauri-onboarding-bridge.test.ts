import { describe, expect, it, vi } from "vitest";
import type {
  AgentControlPreferences,
  NewSessionChoice,
} from "../../shared/agent-contract";
import type { OnboardingEvent } from "../../shared/onboarding";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import { createTauriOnboardingBridge } from "./tauri-onboarding-bridge";

const NO_MODELS = "No models available. Set API keys in environment variables.\n";
const AVAILABLE_MODELS =
  "Provider models\nprovider  model       context  max-out  thinking  images\nlocal     test-model  128K     16K      -         no\n";

const AGENTS: AgentAvailability[] = [
  { id: "omp", name: "Oh My Pi", installed: true },
  { id: "gjc", name: "GJC", installed: true },
  { id: "shell", name: "Shell", installed: true },
];

function setup({
  preferences = { newSession: null } as unknown as AgentControlPreferences,
  agents = AGENTS,
  models = NO_MODELS,
  executable = "/usr/local/bin/gjc",
  handlers,
  reconnect,
  confirm,
}: {
  preferences?: AgentControlPreferences;
  agents?: AgentAvailability[];
  models?: string;
  executable?: string | null;
  reconnect?: () => Promise<void>;
  confirm?: () => Promise<boolean>;
  handlers?: {
    invokeNative?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
    readStore?: (name: string) => Promise<string | null>;
    writeStore?: (name: string, content: string) => Promise<void>;
    applyModelPreset?: (preset: string) => Promise<void>;
  };
} = {}) {
  const store = new Map<string, string>();
  let current = preferences;
  let executableValue = executable;
  const setNewSession = vi.fn(async (choice: NewSessionChoice | null) => {
    current = { ...current, newSession: choice ?? undefined };
    return choice;
  });
  const applyModelPreset = vi.fn(async (preset: string) => {
    if (handlers?.applyModelPreset) await handlers.applyModelPreset(preset);
    current = { ...current, modelPreset: preset };
  });
  let nativeHandler: ((payload: unknown) => void) | undefined;
  const base =
    handlers?.invokeNative ??
    (async (command: string) => {
      if (command === "native_onboarding_gjc_models") return models;
      return null;
    });
  const invokeNative = vi.fn(async (command: string, args: Record<string, unknown>) =>
    command === "native_gjc_resolve" ? (executableValue ?? null) : base(command, args),
  );
  let smoke = false;
  const bridge = createTauriOnboardingBridge({
    settings: {
      getPreferences: async () => current,
      setNewSession,
    },
    applyModelPreset,
    ...(reconnect ? { reconnect } : {}),
    confirm: confirm ?? (async () => true),
    listAgents: async () => agents,
    openExternal: async () => undefined,
    readStore:
      handlers?.readStore ??
      (async (name) => store.get(name) ?? null),
    writeStore:
      handlers?.writeStore ??
      (async (name, content) => {
        store.set(name, content);
      }),
    smokeMode: async () => smoke,
    listenNative: async (handler) => {
      nativeHandler = handler;
      return () => {
        nativeHandler = undefined;
      };
    },
    invokeNative: invokeNative as never,
  });
  return {
    bridge,
    store,
    setNewSession,
    applyModelPreset,
    invokeNative,
    emitNative: (payload: unknown) => nativeHandler?.(payload),
    preferences: () => current,
    setExecutable: (value: string | null) => {
      executableValue = value;
    },
    setSmoke: (value: boolean) => {
      smoke = value;
    },
  };
}

describe("createTauriOnboardingBridge", () => {
  it("asks for an agent first and completes onboarding for a non-GJC agent", async () => {
    const ctx = setup();
    expect(await ctx.bridge.pendingStep()).toBe("agent");
    expect(await ctx.bridge.chooseAgent("omp")).toBeNull();
    expect(ctx.setNewSession).toHaveBeenCalledWith({ agentKind: "omp", surface: "chat" });
    expect(JSON.parse(ctx.store.get("onboarding.json")!).onboarded).toBe(true);
  });

  it("accepts the shell agent", async () => {
    const ctx = setup();
    expect(await ctx.bridge.chooseAgent("shell")).toBeNull();
    expect(ctx.setNewSession).toHaveBeenCalledWith({ agentKind: "shell", surface: "terminal" });
    expect(await ctx.bridge.pendingStep()).toBeNull();
  });

  it("checks models with the GJC executable the native side resolves", async () => {
    const ctx = setup({
      executable: "/custom/gjc",
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: { gjc: { executable: "/custom/gjc" } },
      } as unknown as AgentControlPreferences,
    });
    await expect(ctx.bridge.needsSignIn()).resolves.toBe(true);
    expect(ctx.invokeNative).toHaveBeenCalledWith("native_onboarding_gjc_models", {
      executable: "/custom/gjc",
    });
  });

  it("applies the provider preset and reports a model switch when no models existed", async () => {
    const ctx = setup({
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: {},
      } as unknown as AgentControlPreferences,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_onboarding_gjc_models") return NO_MODELS;
          if (command === "native_onboarding_signin_start") {
            queueMicrotask(() => ctx.emitNative({ kind: "exit", code: 0, stderr: "" }));
            return null;
          }
          return null;
        },
      },
    });
    await expect(ctx.bridge.signIn("anthropic")).resolves.toEqual({ switchedModel: true });
    expect(ctx.applyModelPreset).toHaveBeenCalledWith("claude-opus");
    expect(ctx.setNewSession).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.store.get("onboarding.json")!).onboarded).toBe(true);
  });

  it("leaves the model alone when models were already available", async () => {
    const ctx = setup({
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: {},
      } as unknown as AgentControlPreferences,
      models: AVAILABLE_MODELS,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_onboarding_gjc_models") return AVAILABLE_MODELS;
          if (command === "native_onboarding_signin_start") {
            queueMicrotask(() => ctx.emitNative({ kind: "exit", code: 0, stderr: "" }));
            return null;
          }
          return null;
        },
      },
    });
    await expect(ctx.bridge.signIn("anthropic")).resolves.toEqual({ switchedModel: false });
    expect(ctx.applyModelPreset).not.toHaveBeenCalled();
  });

  it("rejects a second sign-in and a sign-in cancelled before it starts", async () => {
    let releaseModels!: (value: string) => void;
    const models = new Promise<string>((resolve) => {
      releaseModels = resolve;
    });
    const ctx = setup({
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: {},
      } as unknown as AgentControlPreferences,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_onboarding_gjc_models") return models;
          return null;
        },
      },
    });
    const first = ctx.bridge.signIn("anthropic");
    await expect(ctx.bridge.signIn("openai-codex")).rejects.toThrow("already in progress");
    await ctx.bridge.cancelSignIn();
    releaseModels(NO_MODELS);
    await expect(first).rejects.toThrow("Sign-in cancelled");
    expect(ctx.invokeNative).not.toHaveBeenCalledWith(
      "native_onboarding_signin_start",
      expect.anything(),
    );
  });

  it("relays install progress, reconnects, and refuses to reinstall an installed GJC", async () => {
    const events: OnboardingEvent[] = [];
    const reconnect = vi.fn(async () => undefined);
    const ctx = setup({
      executable: null,
      reconnect,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_install_gjc") {
            ctx.emitNative({ type: "install-progress", receivedBytes: 123 });
            return { version: "1.2.3" };
          }
          return null;
        },
      },
    });
    ctx.bridge.onEvent((event) => events.push(event));
    expect(await ctx.bridge.installGjc()).toEqual({ version: "1.2.3" });
    expect(events).toEqual([{ type: "install-progress", receivedBytes: 123 }]);
    expect(reconnect).toHaveBeenCalledTimes(1);
    ctx.setExecutable("/usr/local/bin/gjc");
    await expect(ctx.bridge.installGjc()).rejects.toThrow("already installed");
  });

  it("does not start installing GJC when the confirmation is declined", async () => {
    const ctx = setup({
      executable: null,
      confirm: async () => false,
      handlers: {
        invokeNative: async (command) => (command === "native_install_gjc" ? { version: "1.2.3" } : null),
      },
    });
    await expect(ctx.bridge.installGjc()).rejects.toThrow("Operation cancelled");
    expect(ctx.invokeNative).not.toHaveBeenCalledWith("native_install_gjc", {});
  });

  it("re-cancels a sign-in start that was cancelled while starting", async () => {
    const start = Promise.withResolvers<unknown>();
    const ctx = setup({
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: {},
      } as unknown as AgentControlPreferences,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_onboarding_gjc_models") return NO_MODELS;
          if (command === "native_onboarding_signin_start") return start.promise;
          return null;
        },
      },
    });
    const signing = ctx.bridge.signIn("anthropic");
    await vi.waitFor(() => expect(ctx.invokeNative).toHaveBeenCalledWith("native_onboarding_signin_start", expect.anything()));
    await ctx.bridge.cancelSignIn();
    start.resolve(null);
    await vi.waitFor(() =>
      expect(
        ctx.invokeNative.mock.calls.filter(([command]) => command === "native_onboarding_signin_cancel"),
      ).toHaveLength(2),
    );
    ctx.emitNative({ kind: "exit", code: null, stderr: "" });
    await expect(signing).rejects.toThrow("Sign-in cancelled");
  });

  it("does not mark onboarding done when cancelled while switching the model preset", async () => {
    const presetStarted = Promise.withResolvers<void>();
    const releasePreset = Promise.withResolvers<void>();
    const ctx = setup({
      preferences: {
        newSession: { agentKind: "gjc", surface: "chat" },
        agents: {},
      } as unknown as AgentControlPreferences,
      handlers: {
        invokeNative: async (command) => {
          if (command === "native_onboarding_gjc_models") return NO_MODELS;
          if (command === "native_onboarding_signin_start") {
            queueMicrotask(() => ctx.emitNative({ kind: "exit", code: 0, stderr: "" }));
            return null;
          }
          return null;
        },
        applyModelPreset: async () => {
          presetStarted.resolve();
          await releasePreset.promise;
        },
      },
    });
    const signing = ctx.bridge.signIn("anthropic");
    await presetStarted.promise;
    await ctx.bridge.cancelSignIn();
    releasePreset.resolve();
    await expect(signing).rejects.toThrow("Sign-in cancelled");
    expect(ctx.store.has("onboarding.json")).toBe(false);
  });

  it("does not overwrite onboarding state when reading it fails", async () => {
    const writeStore = vi.fn(async () => undefined);
    const ctx = setup({
      handlers: {
        readStore: async () => {
          throw new Error("read failed");
        },
        writeStore,
      },
    });
    await expect(ctx.bridge.pendingStep()).rejects.toThrow("read failed");
    await expect(ctx.bridge.dismiss()).rejects.toThrow("read failed");
    expect(writeStore).not.toHaveBeenCalled();
  });

  describe("when onboarding is already satisfied", () => {
    it("is done once the environment check has passed, even without an onboarded record", async () => {
      const ctx = setup();
      ctx.store.set("environment-state.json", JSON.stringify({ environmentReady: true }));
      expect(await ctx.bridge.pendingStep()).toBeNull();
      expect(ctx.store.has("onboarding.json")).toBe(false);
    });

    it("notices an environment pass that is recorded after the first look", async () => {
      const ctx = setup();
      expect(await ctx.bridge.pendingStep()).toBe("agent");
      ctx.store.set("environment-state.json", JSON.stringify({ environmentReady: true }));
      expect(await ctx.bridge.pendingStep()).toBeNull();
    });

    it("ignores an environment record that is not a pass or not readable", async () => {
      const ctx = setup();
      ctx.store.set("environment-state.json", JSON.stringify({ environmentReady: false }));
      expect(await ctx.bridge.pendingStep()).toBe("agent");
      ctx.store.set("environment-state.json", "not json");
      expect(await ctx.bridge.pendingStep()).toBe("agent");
    });

    it("surfaces a failing environment read", async () => {
      const ctx = setup({
        handlers: {
          readStore: async (name) => {
            if (name === "environment-state.json") throw new Error("store unavailable");
            return null;
          },
        },
      });
      await expect(ctx.bridge.pendingStep()).rejects.toThrow("store unavailable");
    });

    it("shows no onboarding in a smoke run", async () => {
      const ctx = setup();
      ctx.setSmoke(true);
      expect(await ctx.bridge.pendingStep()).toBeNull();
      await expect(ctx.bridge.needsSignIn()).resolves.toBe(false);
    });
  });

  it("reports GJC as not installed when the native lookup fails to find it", async () => {
    const ctx = setup({
      executable: null,
      preferences: { newSession: { agentKind: "gjc", surface: "chat" } } as unknown as AgentControlPreferences,
    });
    expect(await ctx.bridge.pendingStep()).toBe("install");
  });
});
