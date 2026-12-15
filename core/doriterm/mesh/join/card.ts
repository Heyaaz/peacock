import { base64urlEncode, type KeyPair } from "../../crypto/index.js";
import type { CardBody, MemberKind } from "../records/types.js";

export type OwnCard = Omit<CardBody, "v" | "mesh" | "inviter" | "nonce" | "hostId" | "signPub" | "noisePub">;

export interface MemberIdentity {
  readonly hostId: string;
  readonly sign: KeyPair;
  readonly noisePub: Uint8Array;
}

const nonce = (): string => base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));

export interface CardPlacement {
  readonly mesh: string;
  readonly inviter: string;
  readonly nonce?: string | undefined;
  readonly kind?: MemberKind | undefined;
}

export function cardBodyFor(
  identity: Omit<MemberIdentity, "sign"> & { readonly sign: Pick<KeyPair, "publicKey"> },
  card: OwnCard,
  placement: CardPlacement,
): CardBody {
  const body = {
    mesh: placement.mesh,
    inviter: placement.inviter,
    nonce: placement.nonce ?? nonce(),
    hostId: identity.hostId,
    signPub: base64urlEncode(identity.sign.publicKey),
    noisePub: base64urlEncode(identity.noisePub),
    ...card,
  };
  return placement.kind === undefined ? { v: 1, ...body } : { v: 2, kind: placement.kind, ...body };
}
