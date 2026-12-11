import { MAX_ACTIVE_SESSIONS } from "./wire/index.js";

/**
 * Who a relay session serves, as the host learns it from the session's handshake before its first DATA: a person's
 * device (a paired phone or browser, or a mesh member of kind `client`) or another machine's mesh line (a member of kind
 * `machine`). A session the host never classified (a resume it could not place, a mesh join) is neither.
 */
export type SessionClass = "device" | "peer";

/** Active sessions by class, as host status reports them; `other` is every unclassified one. */
export interface SessionCounts {
  readonly devices: number;
  readonly peers: number;
  readonly other: number;
}

export type Admission<S> =
  | { readonly kind: "admit" }
  /** Admit it once `session`, an active mesh line, is closed to make room. */
  | { readonly kind: "evict"; readonly session: S }
  | { readonly kind: "refuse" };

/**
 * Whether a pending session may become active (contract "Session admission", #3488). Below 32 active sessions it is
 * admitted, exactly as before. At 32 a device takes the slot of the newest active mesh line, so a person's phone is never
 * locked out of a host by the mesh; a mesh line or an unclassified session is refused, and a device's session is never
 * given up for anything. The newest line goes first: the long-standing ones carry the mesh's settled sync.
 */
export function admission<S extends { readonly sessionClass: SessionClass | undefined }>(
  arriving: SessionClass | undefined,
  active: readonly S[],
): Admission<S> {
  if (active.length < MAX_ACTIVE_SESSIONS) return { kind: "admit" };
  if (arriving !== "device") return { kind: "refuse" };
  const peer = active.findLast((session) => session.sessionClass === "peer");
  return peer === undefined ? { kind: "refuse" } : { kind: "evict", session: peer };
}

export function countSessions(active: readonly { readonly sessionClass: SessionClass | undefined }[]): SessionCounts {
  let devices = 0;
  let peers = 0;
  for (const { sessionClass } of active) {
    if (sessionClass === "device") devices += 1;
    if (sessionClass === "peer") peers += 1;
  }
  return { devices, peers, other: active.length - devices - peers };
}
