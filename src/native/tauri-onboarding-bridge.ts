import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  isAgentKindId,
  type AgentKindId,
  type NewSessionChoice,
  type SettingsDesktopBridge,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import {
  SIGN_IN_PROVIDERS,
  type OnboardingDesktopBridge,
  type OnboardingEvent,
  type OnboardingStep,
  type SignInResult,
} from "../../shared/onboarding";
import {
  hasNoAvailableModels,
  type ProviderCommandRunner,
} from "../../shared/provider-availability";
import {
  SignInOutputParser,
  signInFailureMessage,
} from "../../shared/gjc-signin-parser";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import {
  nativeSmokeMode,
  nativeStoreRead,
  nativeStoreWrite,
  parseNativeError,
} from "./native-bridge";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";

const ONBOARDING_EVENT = "native:onboarding";
const STATE_FILE = "onboarding.json";
const ENVIRONMENT_FILE = "environment-state.json";
const PROMPT_SETTLE_MS = 150;

interface OnboardingState {
  onboarded?: boolean;
}

interface ActiveSignIn {
  parser: SignInOutputParser;
  timer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  settle: () => void;
  finish: (code: number | null, stderr: string) => void;
  answer: (text: string) => Promise<void>;
  cancel: () => void;
}

export interface NativeOnboardingOptions {
  settings: Pick<SettingsDesktopBridge, "getPreferences" | "setNewSession">;
  applyModelPreset: (preset: string) => Promise<void>;
  listAgents: () => Promise<AgentAvailability[]>;
  openExternal: (url: string) => Promise<void>;
  invokeNative?: typeof invoke;
  listenNative?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  locateGjc?: () => Promise<string | undefined>;
  reconnect?: () => Promise<void>;
  confirm?: NativeConfirm;
  smokeMode?: () => Promise<boolean>;
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
}

function defaultListen(
  handler: (payload: unknown) => void,
): Promise<UnlistenFn> {
  return listen<unknown>(ONBOARDING_EVENT, (event) => handler(event.payload));
}

export function createTauriOnboardingBridge(
  options: NativeOnboardingOptions,
): OnboardingDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const listenNative = options.listenNative ?? defaultListen;
  const smokeMode = options.smokeMode ?? nativeSmokeMode;
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const ask = options.confirm ?? nativeConfirm;
  let state: OnboardingState | undefined;
  let stateLoading: Promise<OnboardingState> | undefined;
  const listeners = new Set<(event: OnboardingEvent) => void>();
  let stopNative: UnlistenFn | undefined;
  let listening: Promise<void> | undefined;
  let signingIn = false;
  let cancelRequested = false;
  let activeSignIn: ActiveSignIn | undefined;

  const ensureState = async (): Promise<OnboardingState> => {
    if (state) return state;
    stateLoading ??= readStore(STATE_FILE).then((raw) => {
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return parsed && typeof parsed === "object" && parsed.onboarded === true
          ? { onboarded: true }
          : {};
      } catch {
        return {};
      }
    });
    try {
      state = await stateLoading;
    } catch (error) {
      stateLoading = undefined;
      throw parseNativeError(error);
    }
    return state;
  };

  const saveState = async (next: OnboardingState): Promise<void> => {
    await ensureState();
    await writeStore(STATE_FILE, JSON.stringify(next));
    state = next;
  };

  const emit = (event: OnboardingEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const armPromptSettle = (session: ActiveSignIn): void => {
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      session.timer = undefined;
      if (activeSignIn === session) session.settle();
    }, PROMPT_SETTLE_MS);
  };

  const handleNativePayload = (payload: unknown): void => {
    if (!payload || typeof payload !== "object") return;
    const message = payload as Record<string, unknown>;
    if (message.type === "install-progress") {
      const received = message.receivedBytes;
      if (typeof received !== "number" || !Number.isFinite(received) || received < 0)
        return;
      const total = message.totalBytes;
      emit({
        type: "install-progress",
        receivedBytes: received,
        ...(typeof total === "number" && Number.isFinite(total) && total >= 0
          ? { totalBytes: total }
          : {}),
      });
      return;
    }
    if (message.kind === "stdout" && typeof message.text === "string") {
      const session = activeSignIn;
      if (!session) return;
      for (const event of session.parser.push(message.text)) {
        if (event.type === "open-url") {
          void options.openExternal(event.url).catch(() => undefined);
        }
        emit(event);
      }
      armPromptSettle(session);
    } else if (message.kind === "exit") {
      const session = activeSignIn;
      if (!session) return;
      session.finish(
        typeof message.code === "number" ? message.code : null,
        typeof message.stderr === "string" ? message.stderr : "",
      );
    }
  };

  const releaseListener = (): void => {
    if (listeners.size > 0 || signingIn || activeSignIn || !stopNative) return;
    const stop = stopNative;
    stopNative = undefined;
    listening = undefined;
    stop();
  };

  const ensureListener = async (): Promise<void> => {
    if (listening) return listening;
    listening = listenNative(handleNativePayload)
      .then((unlisten) => {
        if (listeners.size === 0 && !signingIn && !activeSignIn) {
          unlisten();
          listening = undefined;
          return;
        }
        stopNative = unlisten;
      })
      .catch((error) => {
        listening = undefined;
        throw error;
      });
    await listening;
  };

  const runModels: ProviderCommandRunner = async (executable) => {
    try {
      const raw = await invokeNative<unknown>("native_onboarding_gjc_models", {
        executable,
      });
      if (typeof raw !== "string") throw new Error("GJC models returned an invalid response");
      return { found: true, exitCode: 0, stdout: raw, stderr: "" };
    } catch {
      return { found: false };
    }
  };

  const locateGjc =
    options.locateGjc ??
    (async (): Promise<string | undefined> => {
      try {
        const found = await invokeNative<unknown>("native_gjc_resolve", {});
        return typeof found === "string" && found ? found : undefined;
      } catch (error) {
        throw parseNativeError(error);
      }
    });

  const environmentReady = async (): Promise<boolean> => {
    let raw: string | null;
    try {
      raw = await readStore(ENVIRONMENT_FILE);
    } catch (error) {
      throw parseNativeError(error);
    }
    if (!raw) return false;
    try {
      return (JSON.parse(raw) as { environmentReady?: unknown }).environmentReady === true;
    } catch {
      return false;
    }
  };

  const signInStep = async (agentKind: AgentKindId): Promise<OnboardingStep | null> => {
    if (agentKind !== "gjc") {
      await saveState({ onboarded: true });
      return null;
    }
    const gjc = await locateGjc();
    if (!gjc) return "install";
    const noModels = await hasNoAvailableModels(runModels, gjc);
    if (noModels === true) return "sign-in";
    if (noModels === false) await saveState({ onboarded: true });
    return null;
  };

  const cancelSignIn = async (): Promise<void> => {
    if (!signingIn) return;
    cancelRequested = true;
    activeSignIn?.cancel();
  };

  return {
    async pendingStep(): Promise<OnboardingStep | null> {
      if (await smokeMode()) return null;
      const current = await ensureState();
      if (current.onboarded || (await environmentReady())) return null;
      const choice = (await options.settings.getPreferences()).newSession;
      if (!choice) return "agent";
      return signInStep(choice.agentKind);
    },
    async listAgents(): Promise<AgentAvailability[]> {
      return options.listAgents();
    },
    async chooseAgent(agentKind: AgentKindId): Promise<OnboardingStep | null> {
      if (!isAgentKindId(agentKind)) throw new Error("Unknown agent");
      await ensureState();
      if (agentKind !== "gjc") {
        const agent = (await options.listAgents()).find(
          (candidate) => candidate.id === agentKind,
        );
        if (!agent?.installed) throw new Error(`${agent?.name ?? agentKind} is not installed`);
      }
      const choice: NewSessionChoice = {
        agentKind,
        surface: agentCatalogEntry(agentKind).defaultSurface,
      };
      await options.settings.setNewSession(choice);
      return signInStep(agentKind);
    },
    async needsSignIn(): Promise<boolean> {
      if (await smokeMode()) return false;
      const gjc = await locateGjc();
      return gjc ? (await hasNoAvailableModels(runModels, gjc)) === true : false;
    },
    async installGjc(): Promise<{ version: string }> {
      if (await locateGjc()) throw new Error("GJC is already installed");
      if (!(await confirmed(ask, "GJC를 설치할까요?", "GJC CLI를 다운로드해 설치합니다.")))
        throw new Error("Operation cancelled");
      await ensureListener();
      try {
        const raw = await invokeNative<unknown>("native_install_gjc", {});
        const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        await options.reconnect?.().catch(() => undefined);
        return { version: typeof record.version === "string" ? record.version : "" };
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    async signIn(providerId: string): Promise<SignInResult> {
      const provider = SIGN_IN_PROVIDERS.find((entry) => entry.id === providerId);
      if (!provider) throw new Error("Unknown sign-in provider");
      if (signingIn) throw new Error("A sign-in is already in progress");
      signingIn = true;
      cancelRequested = false;
      let switchedModel = false;
      try {
        const executable = await locateGjc();
        if (!executable) throw new Error("GJC is not installed");
        if (cancelRequested) throw new Error("Sign-in cancelled");
        const switchModel =
          (await hasNoAvailableModels(runModels, executable)) === true;
        if (cancelRequested) throw new Error("Sign-in cancelled");
        await ensureListener();
        if (cancelRequested) throw new Error("Sign-in cancelled");
        const parser = new SignInOutputParser();
        let resolveOutcome!: () => void;
        let rejectOutcome!: (error: Error) => void;
        const finished = new Promise<void>((resolve, reject) => {
          resolveOutcome = resolve;
          rejectOutcome = reject;
        });
        const session: ActiveSignIn = {
          parser,
          cancelled: false,
          settle: () => {
            for (const event of parser.settle()) emit(event);
          },
          finish: (code: number | null, stderr: string) => {
            if (session.timer) {
              clearTimeout(session.timer);
              session.timer = undefined;
            }
            for (const event of parser.end()) emit(event);
            if (activeSignIn === session) activeSignIn = undefined;
            if (session.cancelled || cancelRequested) {
              rejectOutcome(new Error("Sign-in cancelled"));
            } else if (code === 0) {
              resolveOutcome();
            } else {
              const message = signInFailureMessage(stderr, provider.method);
              rejectOutcome(
                new Error(message ?? `GJC sign-in exited with code ${code ?? "unknown"}`),
              );
            }
          },
          answer: async (text: string) => {
            try {
              await invokeNative("native_onboarding_signin_write", { text });
            } catch (error) {
              throw parseNativeError(error);
            }
          },
          cancel: () => {
            if (session.cancelled) return;
            session.cancelled = true;
            if (session.timer) {
              clearTimeout(session.timer);
              session.timer = undefined;
            }
            void invokeNative("native_onboarding_signin_cancel", {}).catch(() => undefined);
          },
        };
        activeSignIn = session;
        void invokeNative("native_onboarding_signin_start", {
          executable,
          provider: provider.id,
        })
          .then(() => {
            if (session.cancelled || cancelRequested)
              void invokeNative("native_onboarding_signin_cancel", {}).catch(() => undefined);
          })
          .catch((error) => {
            if (activeSignIn === session) activeSignIn = undefined;
            if (session.timer) {
              clearTimeout(session.timer);
              session.timer = undefined;
            }
            rejectOutcome(
              session.cancelled || cancelRequested
                ? new Error("Sign-in cancelled")
                : parseNativeError(error),
            );
          });
        await finished;
        if (cancelRequested) throw new Error("Sign-in cancelled");
        if (switchModel) {
          await options.applyModelPreset(provider.preset);
          switchedModel = true;
        }
        if (cancelRequested) throw new Error("Sign-in cancelled");
        await saveState({ onboarded: true });
        return { switchedModel };
      } finally {
        activeSignIn = undefined;
        signingIn = false;
        cancelRequested = false;
        releaseListener();
      }
    },
    async answer(text: string): Promise<void> {
      if (typeof text !== "string" || !text.trim() || text.length > 8192 || /[\0\r\n]/u.test(text))
        throw new Error("Sign-in answer is invalid");
      const session = activeSignIn;
      if (!session) throw new Error("No sign-in is waiting for an answer");
      await session.answer(text.trim());
    },
    cancelSignIn,
    async dismiss(): Promise<void> {
      await cancelSignIn();
      await saveState({ onboarded: true });
    },
    onEvent(listener: (event: OnboardingEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        releaseListener();
      };
    },
  };
}
