
import type { ReadmitSubject } from "./readmit.js";

export interface Signed {
  readonly body: string;
  readonly sig: string;
}

export const MEMBER_KINDS = ["machine", "client"] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

export interface CardBody {
  readonly v: 1 | 2;
  readonly kind?: MemberKind | undefined;
  readonly mesh: string;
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
export type LegacySubject = CardSubject | RevokeSubject | NameSubject;
export type Subject = LegacySubject | ReadmitSubject;

interface RecordHeader {
  readonly mesh: string;
  readonly by: string;
  readonly n: number;
  readonly prev: readonly string[];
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
export const MAX_OPEN_RECORDS = MAX_RECORDS - 256;
export const LOG_WARN_RECORDS = MAX_RECORDS / 2;
export const MAX_DANGLING = 256;
