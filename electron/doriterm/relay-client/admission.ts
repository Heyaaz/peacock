import { MAX_ACTIVE_SESSIONS } from "./wire/index.js";

export type SessionClass = "device" | "peer";

export interface SessionCounts {
  readonly devices: number;
  readonly peers: number;
  readonly other: number;
}

export type Admission<S> =
  | { readonly kind: "admit" }
  | { readonly kind: "evict"; readonly session: S }
  | { readonly kind: "refuse" };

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
