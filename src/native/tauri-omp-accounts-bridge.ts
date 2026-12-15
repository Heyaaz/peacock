import { invoke } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type {
  OmpAccountsDesktopBridge,
  OmpLoginAnswer,
  OmpLoginEvent,
  OmpLoginOutcome,
  OmpLoginProvider,
  OmpLogoutAccount,
} from "../../shared/omp-accounts";
import {
  callNativeRpc,
  listenNativeEvents,
  parseNativeError,
  respondNativeExtension,
  stopNativeSession,
} from "./native-bridge";
import type { NativeEvent } from "./native-state";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";

const ACCOUNTS_SESSION = "__omp_accounts__";
const IDLE_MS = 120_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface TauriOmpAccountsOptions {
  openExternal: (url: string) => Promise<void>;
  invokeNative?: typeof invoke;
  listenEvents?: (handler: (event: NativeEvent) => void) => Promise<UnlistenFn>;
  callRpc?: typeof callNativeRpc;
  stopSession?: typeof stopNativeSession;
  respondExtension?: typeof respondNativeExtension;
  confirm?: NativeConfirm;
}

export function createTauriOmpAccountsBridge(
  options: TauriOmpAccountsOptions,
): OmpAccountsDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const listenEvents = options.listenEvents ?? listenNativeEvents;
  const callRpc = options.callRpc ?? callNativeRpc;
  const stopSession = options.stopSession ?? stopNativeSession;
  const respondExtension = options.respondExtension ?? respondNativeExtension;
  const listeners = new Set<(event: OmpLoginEvent) => void>();
  let active: {
    providerId: string;
    requests: Map<string, "input" | "confirm" | "select">;
    cancelled: boolean;
  } | undefined;
  let started = false;
  let starting: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let listening: Promise<void> | undefined;

  const emit = (event: OmpLoginEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const ensureListener = (): Promise<void> => {
    listening ??= listenEvents((event) => {
      if (event.sessionId !== ACCOUNTS_SESSION) return;
      if (event.kind === "exited") {
        started = false;
        return;
      }
      if (event.kind !== "frame") return;
      const frame = record(event.frame);
      if (frame.type !== "extension_ui_request") return;
      const login = active;
      const id = string(frame.id);
      if (!login || !id) return;
      switch (frame.method) {
        case "open_url": {
          const web = (value: unknown) => {
            const url = string(value);
            return url && /^https?:\/\//iu.test(url) ? url : undefined;
          };
          const launch = web(frame.launchUrl) ?? web(frame.url);
          if (!launch) return;
          void options.openExternal(launch).catch(() => undefined);
          emit({
            kind: "open_url",
            url: web(frame.url) ?? launch,
            ...(string(frame.instructions) ? { instructions: string(frame.instructions)! } : {}),
          });
          return;
        }
        case "notify":
          emit({
            kind: "progress",
            message: string(frame.message) ?? "",
            tone:
              frame.notifyType === "error"
                ? "error"
                : frame.notifyType === "warning"
                  ? "warning"
                  : "info",
          });
          return;
        case "input":
          login.requests.set(id, "input");
          emit({
            kind: "input",
            requestId: id,
            title: string(frame.title) ?? "",
            ...(string(frame.placeholder) ? { placeholder: string(frame.placeholder)! } : {}),
          });
          return;
        case "confirm":
          login.requests.set(id, "confirm");
          emit({
            kind: "confirm",
            requestId: id,
            title: string(frame.title) ?? "",
            ...(string(frame.message) ? { message: string(frame.message)! } : {}),
          });
          return;
        case "select": {
          const selectOptions = Array.isArray(frame.options)
            ? frame.options.filter((option): option is string => typeof option === "string")
            : [];
          login.requests.set(id, "select");
          emit({
            kind: "select",
            requestId: id,
            title: string(frame.title) ?? "",
            options: selectOptions,
          });
          return;
        }
        case "cancel": {
          const target = string(frame.targetId);
          if (target && login.requests.delete(target)) emit({ kind: "closed", requestId: target });
          return;
        }
        default:
          return;
      }
    }).then(() => undefined);
    return listening;
  };

  const clearIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const scheduleIdle = (): void => {
    if (active) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (active || !started) return;
      started = false;
      void stopSession(ACCOUNTS_SESSION).catch(() => undefined);
    }, IDLE_MS);
  };

  const ensureSession = async (): Promise<void> => {
    if (started) return;
    starting ??= (async () => {
      await ensureListener();
      try {
        await invokeNative("native_start", {
          cwd: null,
          resumeFile: null,
          sessionId: ACCOUNTS_SESSION,
          approvalMode: null,
          model: null,
          noSession: true,
        });
        started = true;
      } catch (error) {
        throw parseNativeError(error);
      } finally {
        starting = undefined;
      }
    })();
    return starting;
  };

  const rpc = async (frame: Record<string, unknown> & { type: string }, timeoutMs = 30_000) => {
    await ensureSession();
    const response = await callRpc<Record<string, unknown>>(ACCOUNTS_SESSION, frame, timeoutMs);
    if (response.success === false) {
      const error = typeof response.error === "string" ? response.error : record(response.error);
      const message =
        typeof error === "string"
          ? error
          : string(error.message) ?? string(error.code) ?? `OMP RPC ${frame.type} failed`;
      throw new Error(message);
    }
    return record(response.data);
  };

  return {
    async listProviders(): Promise<OmpLoginProvider[]> {
      clearIdle();
      try {
        const data = await rpc({ type: "get_login_providers" });
        return (Array.isArray(data.providers) ? data.providers : [])
          .map(record)
          .flatMap((provider): OmpLoginProvider[] => {
            const id = string(provider.id);
            return id
              ? [
                  {
                    id,
                    name: string(provider.name) ?? id,
                    available: provider.available !== false,
                    authenticated: provider.authenticated === true,
                  },
                ]
              : [];
          });
      } finally {
        scheduleIdle();
      }
    },
    async listAccounts(providerId: string): Promise<OmpLogoutAccount[]> {
      clearIdle();
      try {
        const data = await rpc({ type: "get_logout_accounts", providerId });
        return (Array.isArray(data.accounts) ? data.accounts : [])
          .map(record)
          .flatMap((account): OmpLogoutAccount[] => {
            if (
              typeof account.credentialId !== "number" ||
              !Number.isInteger(account.credentialId)
            )
              return [];
            return [
              {
                credentialId: account.credentialId,
                provider: string(account.provider) ?? providerId,
                label: string(account.label) ?? "",
                detail: string(account.detail) ?? "",
                type: account.type === "api_key" ? "api_key" : "oauth",
                active: account.active === true,
              },
            ];
          });
      } finally {
        scheduleIdle();
      }
    },
    async login(providerId: string): Promise<OmpLoginOutcome> {
      if (active) throw new Error("A login is already running");
      const login = {
        providerId,
        requests: new Map<string, "input" | "confirm" | "select">(),
        cancelled: false,
      };
      active = login;
      clearIdle();
      try {
        const data = await rpc({ type: "login", providerId }, LOGIN_TIMEOUT_MS);
        if (data.success === false || data.cancelled === true) {
          return login.cancelled ? { status: "cancelled" } : { status: "failed", error: "Login failed" };
        }
        return { status: "done", providerId };
      } catch (error) {
        if (login.cancelled) return { status: "cancelled" };
        return {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        for (const requestId of login.requests.keys()) emit({ kind: "closed", requestId });
        if (active === login) active = undefined;
        scheduleIdle();
      }
    },
    respond(requestId: string, answer: OmpLoginAnswer): Promise<void> {
      const login = active;
      const method = login?.requests.get(requestId);
      if (!login || !method) return Promise.resolve();
      login.requests.delete(requestId);
      if (answer === null) {
        return respondExtension(ACCOUNTS_SESSION, requestId, { kind: "cancelled" });
      }
      if (method === "confirm") {
        return respondExtension(ACCOUNTS_SESSION, requestId, {
          kind: "confirmed",
          confirmed: answer === true,
        });
      }
      return respondExtension(ACCOUNTS_SESSION, requestId, {
        kind: "value",
        value: String(answer),
      });
    },
    async cancelLogin(): Promise<void> {
      const login = active;
      if (!login) return;
      login.cancelled = true;
      started = false;
      await stopSession(ACCOUNTS_SESSION).catch(() => undefined);
    },
    async logout(providerId: string, credentialId: number): Promise<void> {
      if (typeof providerId !== "string" || !providerId.trim()) throw new Error("Provider ID is required");
      if (typeof credentialId !== "number" || !Number.isInteger(credentialId))
        throw new Error("Credential ID must be an integer");
      const agreed = await confirmed(
        options.confirm ?? nativeConfirm,
        "omp에서 이 계정을 로그아웃할까요?",
        `${providerId} · omp가 저장한 자격 증명을 지웁니다.`,
      );
      if (!agreed) throw new Error("Operation cancelled");
      clearIdle();
      try {
        await rpc({ type: "logout", providerId, credentialId });
      } finally {
        scheduleIdle();
      }
    },
    onLoginEvent(listener: (event: OmpLoginEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
