import { JoinRefused } from "./refused.js";

export type JoinTarget =
  | { readonly kind: "link"; readonly mesh: boolean }
  | { readonly kind: "code" }
  | { readonly kind: "host" };

export type InviteKind = "link" | "code";

const admitted: unique symbol = Symbol("doriface mesh invite");

export interface MeshInvite {
  readonly [admitted]: InviteKind;
}

export const HOST_TARGET_REFUSAL = "mesh join takes a mesh pairing link or code, not a hostId";
export const DEVICE_LINK_REFUSAL = "this link pairs a device: run doriface-host mesh pair on the member";

export function meshInviteOf(target: JoinTarget): MeshInvite {
  if (target.kind === "host") throw new JoinRefused(HOST_TARGET_REFUSAL);
  if (target.kind === "link" && !target.mesh) throw new JoinRefused(DEVICE_LINK_REFUSAL);
  return { [admitted]: target.kind };
}

export const inviteKindOf = (invite: MeshInvite): InviteKind => invite[admitted];
