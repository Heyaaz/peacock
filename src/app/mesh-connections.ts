import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MeshDesktopBridge, MeshState } from "../../shared/mesh-ipc";
import { isDefaultRelay, savedRelay } from "./relay-label";
import { remoteMessage } from "./remote-access";

/**
 * The relay-server side of 기기 연결 (internally "the mesh") as state: other computers
 * this Mac connects to, devices that reach this Mac through the relay server, and the
 * signed list of trusted devices.
 *
 * `useMesh` owns the bridge and the state; the map, the detail panel, the add-device
 * flow and 이 Mac 설정 all read and act through it, so a code issued in one place and
 * a switch flipped in another never disagree.
 */

/** The message the host throws when there is no relay at all; the page shows it before it gets that far. */
export const RELAY_REQUIRED = "중계 서버 주소를 먼저 입력해 주세요.";

/** How often the page rereads the mesh while it is open: a machine's line goes from "연결 중" to "연결됨" on its own. */
const MESH_POLL_MS = 5_000;

export interface MeshConnections {
  bridge: MeshDesktopBridge;
  state: MeshState | null;
  /** The action running now, by label (`conn:<id>`, `pair-code`, ...), or null. */
  busy: string | null;
  error: string;
  /** Runs one bridge call, adopts the state it returns, and reports whether it worked. */
  run: (label: string, action: () => Promise<MeshState | void>) => Promise<boolean>;
  refresh: () => Promise<void>;
  /** The relay address being typed under 이 Mac 설정 (blank: the default, when there is one). */
  relayDraft: string;
  setRelayDraft: (value: string) => void;
  /** The relay this Mac uses now: its saved address, else the default, else "". */
  relay: string;
  setAllowed: (enabled: boolean) => Promise<boolean>;
  saveRelay: () => Promise<boolean>;
  /** SVG markup of the QR for the code this Mac issued, or "". */
  hostQr: string;
  /**
   * Whether to say that an update switched the uplink off for using the old shared relay (`MeshState.relayNotice`).
   * The host is told at once that it was said, so it shows on this visit only, until closed.
   */
  relayNotice: boolean;
  closeRelayNotice: () => void;
}

/** The mesh as React state, or `null` where there is no desktop bridge. */
export function useMesh(bridge: MeshDesktopBridge | undefined): MeshConnections | null {
  const [state, setState] = useState<MeshState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [relayDraft, setRelayDraft] = useState("");
  const [hostQr, setHostQr] = useState("");
  const [relayNotice, setRelayNotice] = useState(false);
  // Bumped by every call; a poll that started before an action must not undo it.
  const generation = useRef(0);
  const busyRef = useRef<string | null>(null);
  // The draft is seeded once: the poll must not put back an address the user is clearing.
  const draftSeeded = useRef(false);
  // Whether the error on screen is a failed read of the state rather than a failed action: a later
  // poll may take back its own kind, never the reason an action did not happen.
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
        // A notice that fails to clear on the host comes back next visit, which is better than never showing it.
        void bridge?.dismissRelayNotice().catch(() => undefined);
      }
    },
    [bridge],
  );

  /**
   * Rereads the state. Asked for (the first load, 새로고침), it reports the outcome; on the timer it
   * only adopts what it reads and clears an earlier failed read, since an action's error must stay
   * until the next action or a read the user asked for.
   */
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
  // A blank draft means "the default"; with no default the host keeps its saved address.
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
    // Switching off sends no address: what is half-typed in the field is not saved by the way.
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

/** The machine a pairing added: the one in the new state that was not in the old. */
export function addedMachineId(before: MeshState | null, after: MeshState): string | null {
  const known = new Set((before?.machines ?? []).map((machine) => machine.id));
  return after.machines.find((machine) => !known.has(machine.id))?.id ?? null;
}

/** The first groups of a security code: enough to compare at a glance, short enough for a row. */
export function shortFingerprint(fingerprint: string): string {
  return fingerprint.length > 19 ? `${fingerprint.slice(0, 19)}…` : fingerprint;
}
