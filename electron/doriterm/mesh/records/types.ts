// The record and member-card shapes ("Mesh" > "Records").

import type { ReadmitSubject } from "./readmit.js";

/** A signed record or member card: the exact body bytes the signer produced, and its signature (base64url). */
export interface Signed {
  readonly body: string;
  readonly sig: string;
}

export const MEMBER_KINDS = ["machine", "client"] as const;
/** What a member's keys may do: a machine dials peers, a client connects to machines. */
export type MemberKind = (typeof MEMBER_KINDS)[number];

export interface CardBody {
  /** 1 is the format every released build reads and can only mean a machine; 2 carries an explicit kind. */
  readonly v: 1 | 2;
  /** Written by 2 and required there; a version 1 card is a machine, because that is all it could ever have meant. */
  readonly kind?: MemberKind | undefined;
  /** The meshId, or "-" only in the founder's own card. */
  readonly mesh: string;
  /** The admitting member's signPub, the member's own signPub in a rekey, or "-" only in the founder's own card. */
  readonly inviter: string;
  readonly nonce: string;
  readonly hostId: string;
  readonly signPub: string;
  readonly noisePub: string;
  readonly devicePub?: string;
  readonly name: string;
  readonly hcId: string;
}

export const RECORD_TYPES = ["found", "admit", "revoke", "name", "rekey", "ack", "readmit"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export const REVOKE_REASONS = ["revoke", "compromised", "leave"] as const;
export type RevokeReason = (typeof REVOKE_REASONS)[number];

export interface CardSubject {
  readonly card: Signed;
}
export interface RevokeSubject {
  readonly signPubs: readonly string[];
  readonly reason: RevokeReason;
}
export interface NameSubject {
  readonly signPub: string;
  readonly name: string;
}
/** What a version 2 record can carry; a readmit subject exists only in a version 3 `readmit` record. */
export type LegacySubject = CardSubject | RevokeSubject | NameSubject;
export type Subject = LegacySubject | ReadmitSubject;

interface RecordHeader {
  /** The meshId, or "-" only in the found record. */
  readonly mesh: string;
  readonly by: string;
  readonly n: number;
  readonly prev: readonly string[];
  /** Signer time, display only. */
  readonly at?: string;
}

export const READMIT_RECORD_VERSION = 3;

export type RecordBody = RecordHeader &
  (
    | { readonly v: 2; readonly type: Exclude<RecordType, "readmit">; readonly subject?: LegacySubject }
    | { readonly v: typeof READMIT_RECORD_VERSION; readonly type: "readmit"; readonly subject: ReadmitSubject }
  );

export const MAX_BODY_BYTES = 2048;
export const MAX_PREV = 64;
export const MAX_REVOKE_SUBJECTS = 16;
export const MAX_RECORDS = 4096;
/**
 * Records of any kind fit below this; the last 256 slots up to MAX_RECORDS take only the removal of another member
 * (a `revoke` for `revoke` or `compromised`), so removing a machine always fits.
 */
export const MAX_OPEN_RECORDS = MAX_RECORDS - 256;
/** A healthy mesh stays far below this; past it, status warns that the log is filling. */
export const LOG_WARN_RECORDS = MAX_RECORDS / 2;
export const MAX_DANGLING = 256;
