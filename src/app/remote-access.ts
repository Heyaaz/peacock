import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteAccessState, RemoteDesktopBridge, RemotePermission } from "../../shared/remote-protocol";
import { t } from "../i18n";

/**
 * Desktop-side remote access over Tailscale, as state: the bridge calls, the QR image,
 * and the small clocks and clipboard helpers the 기기 연결 page shares. The pieces that
 * draw it are in remote-access-panel.tsx.
 *
 * Everything a phone needs comes from here — the HTTPS address, the connection code,
 * and the per-device permission.
 */

/**
 * Copies through the browser clipboard, refusing instead of pretending.
 *
 * An unavailable clipboard must reject: a resolved optional call would let the
 * panel report "복사됨" for text that never left the page.
 */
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

/**
 * Which value was just copied, for a moment, and why a copy failed.
 *
 * Every copy button on the page wants the same short "done" mark and the same refusal
 * when the clipboard is missing, so each component keeps its own instance.
 */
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

/**
 * What the page can ask of the host. Each call but `editPort` resolves whether the host did it; when it did not,
 * its reason is in `error`, so a caller only decides what to do next (close a detail, say, only on success).
 */
export interface RemoteAccessActions {
  toggle(): Promise<boolean>;
  refresh(): Promise<boolean>;
  editPort(value: string): void;
  applyPort(): Promise<boolean>;
  issueCode(permission: RemotePermission): Promise<boolean>;
  clearCode(): Promise<boolean>;
  setDevicePermission(deviceId: string, permission: RemotePermission): Promise<boolean>;
  revokeDevice(deviceId: string): Promise<boolean>;
  /** Terminal access for one control device; absent where the host has no terminal switches. */
  setDeviceTerminal?(deviceId: string, enabled: boolean): Promise<boolean>;
  /** Whether phones with terminal access may open this other computer's shells; absent as above. */
  setTerminalMachine?(machineId: string, allowed: boolean): Promise<boolean>;
}

/** What `useRemoteAccess` hands the page: the host's state and what can be done with it. */
export interface RemoteAccess {
  state: RemoteAccessState | null;
  busy: string | null;
  error: string;
  /** SVG markup for the connection QR, or an empty string when there is none. */
  qr: string;
  portDraft: string;
  actions: RemoteAccessActions;
}

/** How often 기기 연결 rereads the phone side while it is open, as it does the relay side: a phone that comes in, or goes, shows without 새로고침. */
const REMOTE_POLL_MS = 5_000;

export function shouldApplyRemoteResponse(
  responseGeneration: number,
  latestGeneration: number,
): boolean {
  return responseGeneration === latestGeneration;
}

/**
 * The remote-access host as React state, or `null` where there is no desktop bridge.
 *
 * Every call takes a generation number, and only the newest call's answer is applied:
 * a slow refresh that lands after a toggle would otherwise put the old switch back.
 * While the page is open the state is reread every few seconds; a reread takes no
 * generation of its own, so it can never make an action's answer stale.
 */
export function useRemoteAccess(bridge: RemoteDesktopBridge | undefined): RemoteAccess | null {
  const [state, setState] = useState<RemoteAccessState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [qr, setQr] = useState<string>("");
  const [portDraft, setPortDraft] = useState("");
  const requestGeneration = useRef(0);
  const busyRef = useRef<string | null>(null);
  // Whether the error on screen is a failed read rather than a failed action: a reread may take
  // back its own kind, never the reason an action did not happen.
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
        // Done even when a newer call's answer is the one shown.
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
    // One reread at a time: the host may take seconds to answer (it asks Tailscale), and ticks must not pile up behind it.
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading || busyRef.current !== null || document.visibilityState === "hidden") return;
      reading = true;
      const generation = requestGeneration.current;
      void bridge
        .getState()
        .then((next) => {
          if (!active || !shouldApplyRemoteResponse(generation, requestGeneration.current)) return;
          // Only the state: the port being typed stays as typed.
          setState(next);
          if (readFailed.current) {
            readFailed.current = false;
            setError("");
          }
        })
        // A failed reread leaves the page as it was and says nothing; the next one may work.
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

/**
 * Whether a phone can reach this Mac right now: access is on, its server listens, and
 * Tailscale is up. The map draws a phone's line from this, not from the phone itself.
 */
export function remoteReachable(state: RemoteAccessState | null): boolean {
  return Boolean(state?.enabled && state.running && state.tailscale.connected);
}

/** The address a phone opens, without the trailing slash Serve publishes. */
export function remoteAddress(state: RemoteAccessState | null): string {
  return state?.baseUrl?.replace(/\/$/u, "") ?? "";
}

/**
 * The clock a countdown reads, ticking every `interval` ms while there is one to show.
 * A code expires on the host's clock while the page stays open, so the label is kept
 * honest instead of freezing at first render.
 */
export function useNow(interval: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (interval === null) return;
    // The clock may have stood still while there was nothing to count: catch up first.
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

/** A failure as the user reads it: a known host message is translated, anything else kept. */
export function remoteMessage(failure: unknown): string {
  return t(failure instanceof Error ? failure.message : String(failure));
}
