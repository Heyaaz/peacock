import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MeshDesktopBridge, MeshState } from "../../shared/mesh-ipc";
import { isDefaultRelay, savedRelay } from "./relay-label";
import { remoteMessage } from "./remote-access";


export const RELAY_REQUIRED = "중계 서버 주소를 먼저 입력해 주세요.";

const MESH_POLL_MS = 5_000;

export interface MeshConnections {
  bridge: MeshDesktopBridge;
  state: MeshState | null;
  busy: string | null;
  error: string;
  run: (label: string, action: () => Promise<MeshState | void>) => Promise<boolean>;
  refresh: () => Promise<void>;
  relayDraft: string;
  setRelayDraft: (value: string) => void;
  relay: string;
  setAllowed: (enabled: boolean) => Promise<boolean>;
  saveRelay: () => Promise<boolean>;
  hostQr: string;
  relayNotice: boolean;
  closeRelayNotice: () => void;
}

export function useMesh(bridge: MeshDesktopBridge | undefined): MeshConnections | null {
  const [state, setState] = useState<MeshState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [relayDraft, setRelayDraft] = useState("");
  const [hostQr, setHostQr] = useState("");
  const [relayNotice, setRelayNotice] = useState(false);
  const generation = useRef(0);
  const busyRef = useRef<string | null>(null);
  const draftSeeded = useRef(false);
  const readFailed = useRef(false);
  const noticeTaken = useRef(false);

  const adopt = useCallback(
    (next: MeshState) => {
      setState(next);
      if (!draftSeeded.current) {
        draftSeeded.current = true;
        const stored = next.hostUplink.relayUrl;
        setRelayDraft(isDefaultRelay(stored, next.defaultRelayUrl) ? "" : stored.trim());
      }
      if (next.relayNotice && !noticeTaken.current) {
        noticeTaken.current = true;
        setRelayNotice(true);
        void bridge?.dismissRelayNotice().catch(() => undefined);
      }
    },
    [bridge],
  );

  const read = useCallback(
    async (asked: boolean): Promise<void> => {
      if (!bridge) return;
      const mine = ++generation.current;
      try {
        const next = await bridge.getState();
        if (mine !== generation.current) return;
        adopt(next);
        if (asked || readFailed.current) {
          readFailed.current = false;
          setError("");
        }
      } catch (failure) {
        if (!asked || mine !== generation.current) return;
        readFailed.current = true;
        setError(remoteMessage(failure));
      }
    },
    [adopt, bridge],
  );
  const refresh = useCallback(() => read(true), [read]);

  const run = useCallback(
    async (label: string, action: () => Promise<MeshState | void>): Promise<boolean> => {
      const mine = ++generation.current;
      busyRef.current = label;
      setBusy(label);
      readFailed.current = false;
      setError("");
      try {
        const next = await action();
        if (next && mine === generation.current) adopt(next);
        return true;
      } catch (failure) {
        setError(remoteMessage(failure));
        return false;
      } finally {
        if (busyRef.current === label) {
          busyRef.current = null;
          setBusy(null);
        }
      }
    },
    [adopt],
  );

  useEffect(() => {
    void refresh();
    if (!bridge) return;
    const timer = window.setInterval(() => {
      if (busyRef.current !== null || document.visibilityState === "hidden") return;
      void read(false);
    }, MESH_POLL_MS);
    return () => window.clearInterval(timer);
  }, [bridge, read, refresh]);

  const qrLink = state?.hostUplink.pairing?.qrLink ?? "";
  useEffect(() => {
    if (!qrLink) {
      setHostQr("");
      return;
    }
    let active = true;
    void QRCode.toString(qrLink, {
      type: "svg",
      margin: 1,
      width: 176,
      color: { dark: "#111111", light: "#ffffff" },
    })
      .then((svg) => {
        if (active) setHostQr(svg);
      })
      .catch(() => {
        if (active) setHostQr("");
      });
    return () => {
      active = false;
    };
  }, [qrLink]);

  if (!bridge) return null;
  const defaultRelay = state?.defaultRelayUrl ?? "";
  const relayToSend = (): string | undefined => relayDraft.trim() || defaultRelay.trim() || undefined;
  return {
    bridge,
    state,
    busy,
    error,
    run,
    refresh,
    relayDraft,
    setRelayDraft,
    relay: savedRelay(state?.hostUplink.relayUrl, defaultRelay),
    hostQr,
    relayNotice,
    closeRelayNotice: () => setRelayNotice(false),
    setAllowed: (enabled) =>
      run("uplink", () => bridge.setHostUplink(enabled ? { enabled, relayUrl: relayToSend() } : { enabled })),
    saveRelay: () =>
      run("relay-save", () =>
        bridge.setHostUplink({
          enabled: state?.hostUplink.enabled === true,
          relayUrl: relayToSend(),
        }),
      ),
  };
}

export function addedMachineId(before: MeshState | null, after: MeshState): string | null {
  const known = new Set((before?.machines ?? []).map((machine) => machine.id));
  return after.machines.find((machine) => !known.has(machine.id))?.id ?? null;
}

export function shortFingerprint(fingerprint: string): string {
  return fingerprint.length > 19 ? `${fingerprint.slice(0, 19)}…` : fingerprint;
}
