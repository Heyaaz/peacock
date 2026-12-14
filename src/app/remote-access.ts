import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteAccessState, RemoteDesktopBridge, RemotePermission } from "../../shared/remote-protocol";
import { t } from "../i18n";


export async function writeClipboard(text: string): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard?.writeText) {
    throw new Error(t("클립보드를 사용할 수 없습니다. 값을 직접 선택해 복사해 주세요."));
  }
  try {
    await clipboard.writeText(text);
  } catch {
    throw new Error(t("복사하지 못했습니다. 값을 직접 선택해 복사해 주세요."));
  }
}

export function useCopyFeedback(): {
  copied: string | null;
  copyError: string;
  copy: (tag: string, value: string) => Promise<void>;
} {
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState("");
  const copy = useCallback(async (tag: string, value: string): Promise<void> => {
    try {
      await writeClipboard(value);
      setCopyError("");
      setCopied(tag);
      window.setTimeout(() => setCopied((current) => (current === tag ? null : current)), 1400);
    } catch (failure) {
      setCopied(null);
      setCopyError(remoteMessage(failure));
    }
  }, []);
  return { copied, copyError, copy };
}

export interface RemoteAccessActions {
  toggle(): Promise<boolean>;
  refresh(): Promise<boolean>;
  editPort(value: string): void;
  applyPort(): Promise<boolean>;
  issueCode(permission: RemotePermission): Promise<boolean>;
  clearCode(): Promise<boolean>;
  setDevicePermission(deviceId: string, permission: RemotePermission): Promise<boolean>;
  revokeDevice(deviceId: string): Promise<boolean>;
  setDeviceTerminal?(deviceId: string, enabled: boolean): Promise<boolean>;
  setTerminalMachine?(machineId: string, allowed: boolean): Promise<boolean>;
}

export interface RemoteAccess {
  state: RemoteAccessState | null;
  busy: string | null;
  error: string;
  qr: string;
  portDraft: string;
  actions: RemoteAccessActions;
}

const REMOTE_POLL_MS = 5_000;

export function shouldApplyRemoteResponse(
  responseGeneration: number,
  latestGeneration: number,
): boolean {
  return responseGeneration === latestGeneration;
}

export function useRemoteAccess(bridge: RemoteDesktopBridge | undefined): RemoteAccess | null {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [qr, setQr] = useState<string>("");
  const [portDraft, setPortDraft] = useState("");
  const requestGeneration = useRef(0);
  const busyRef = useRef<string | null>(null);
  const readFailed = useRef(false);

  const apply = useCallback((next: RemoteAccessState) => {
    setState(next);
    if (next.port) setPortDraft(String(next.port));
  }, []);

  const run = useCallback(
    async (label: string, action: () => Promise<RemoteAccessState>): Promise<boolean> => {
      const generation = ++requestGeneration.current;
      busyRef.current = label;
      setBusy(label);
      readFailed.current = false;
      setError("");
      try {
        const next = await action();
        if (shouldApplyRemoteResponse(generation, requestGeneration.current)) apply(next);
        return true;
      } catch (failure) {
        if (shouldApplyRemoteResponse(generation, requestGeneration.current))
          setError(remoteMessage(failure));
        return false;
      } finally {
        if (shouldApplyRemoteResponse(generation, requestGeneration.current)) {
          busyRef.current = null;
          setBusy(null);
        }
      }
    },
    [apply],
  );

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const generation = ++requestGeneration.current;
    void bridge
      .getState()
      .then((next) => {
        if (active && shouldApplyRemoteResponse(generation, requestGeneration.current)) apply(next);
      })
      .catch((failure: unknown) => {
        if (!active || !shouldApplyRemoteResponse(generation, requestGeneration.current)) return;
        readFailed.current = true;
        setError(remoteMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [apply, bridge]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading || busyRef.current !== null || document.visibilityState === "hidden") return;
      reading = true;
      const generation = requestGeneration.current;
      void bridge
        .getState()
        .then((next) => {
          if (!active || !shouldApplyRemoteResponse(generation, requestGeneration.current)) return;
          setState(next);
          if (readFailed.current) {
            readFailed.current = false;
            setError("");
          }
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
        });
    }, REMOTE_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [bridge]);

  const pairingUrl = state?.baseUrl
    ? `${state.baseUrl.replace(/\/$/u, "")}/#pair=${state.pairing?.code ?? ""}`
    : "";

  useEffect(() => {
    if (!state?.pairing?.code || !pairingUrl) {
      setQr("");
      return;
    }
    let active = true;
    void QRCode.toString(pairingUrl, { type: "svg", margin: 1, width: 220 })
      .then((svg) => {
        if (active) setQr(svg);
      })
      .catch(() => {
        if (active) setQr("");
      });
    return () => {
      active = false;
    };
  }, [pairingUrl, state?.pairing?.code]);

  if (!bridge) return null;
  return {
    state,
    busy,
    error,
    qr,
    portDraft,
    actions: {
      toggle: () => run("toggle", () => bridge.setEnabled(!(state?.enabled ?? false))),
      refresh: () => run("refresh", () => bridge.refresh()),
      editPort: (value) => setPortDraft(value),
      applyPort: () => run("port", () => bridge.setPort(Number(portDraft))),
      issueCode: (permission) => run("pairing", () => bridge.issuePairingCode(permission)),
      clearCode: () => run("clear-pairing", () => bridge.clearPairingCode()),
      setDevicePermission: (deviceId, permission) =>
        run("permission", () => bridge.setDevicePermission(deviceId, permission)),
      revokeDevice: (deviceId) => run("revoke", () => bridge.revokeDevice(deviceId)),
      ...(bridge.setDeviceTerminal
        ? {
            setDeviceTerminal: (deviceId: string, enabled: boolean) =>
              run("terminal", () => bridge.setDeviceTerminal!(deviceId, enabled)),
          }
        : {}),
      ...(bridge.setTerminalMachine
        ? {
            setTerminalMachine: (machineId: string, allowed: boolean) =>
              run("terminal-machine", () => bridge.setTerminalMachine!(machineId, allowed)),
          }
        : {}),
    },
  };
}

export function remoteReachable(state: RemoteAccessState | null): boolean {
  return Boolean(state?.enabled && state.running && state.tailscale.connected);
}

export function remoteAddress(state: RemoteAccessState | null): string {
  return state?.baseUrl?.replace(/\/$/u, "") ?? "";
}

export function useNow(interval: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (interval === null) return;
    const catchUp = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => setNow(Date.now()), interval);
    return () => {
      window.clearTimeout(catchUp);
      window.clearInterval(timer);
    };
  }, [interval]);
  return now;
}

export function expiryRemaining(expiresAt: string, now: number): number {
  const remaining = new Date(expiresAt).getTime() - now;
  return Number.isFinite(remaining) ? remaining : 0;
}

export function expiryLabel(expiresAt: string, now: number): string {
  const remaining = expiryRemaining(expiresAt, now);
  if (remaining <= 0) return t("만료됨");
  const minutes = Math.floor(remaining / 60_000);
  const seconds = Math.floor((remaining % 60_000) / 1000);
  return minutes > 0 ? t`${minutes}분 남음` : t`${seconds}초 남음`;
}

export function remoteMessage(failure: unknown): string {
  return t(failure instanceof Error ? failure.message : String(failure));
}
