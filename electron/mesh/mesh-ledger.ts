import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MeshLedgerMember, MeshLedgerSummary } from "../../shared/mesh-ipc.js";
import {
  base64urlDecode,
  base64urlEncode,
  fingerprintOf,
  hostIdOf,
} from "../doriterm/crypto/index.js";
import {
  hashOf,
  mergeAtDoor,
  meshIdOf,
  parseRecord,
  signCard,
  signRecord,
  viewOf,
  type CardBody,
  type RecordBody,
  type RevokeReason,
  type Signed,
} from "../doriterm/mesh/index.js";
import type { MeshStore } from "./mesh-store.js";

interface PersistedLedger {
  version: 1;
  records: Signed[];
}

/**
 * Signed Ed25519 Mesh Membership Ledger built directly on Doriterm's `packages/mesh` R3 engine.
 * Supports founding a mesh, admitting signed member cards, merging gossip records,
 * renaming members, and revoking (including `--compromised` subtree revocation).
 */
export class MeshLedgerService {
  private readonly filePath: string;
  private records: Signed[];

  constructor(
    userDataDirectory: string,
    private readonly store: MeshStore,
  ) {
    this.filePath = path.join(userDataDirectory, "doriterm-mesh-ledger.json");
    this.records = this.load();
  }

  get allRecords(): readonly Signed[] {
    return this.records;
  }

  foundMesh(meshName?: string): MeshLedgerSummary {
    if (this.records.length > 0) {
      return this.summary();
    }
    const id = this.store.hostIdentity;
    const signPub = base64urlEncode(id.sign.publicKey);
    const noisePub = base64urlEncode(id.noise.publicKey);
    const name = sanitizeMeshName(meshName?.trim() || this.store.deviceName);
    const cardBody: CardBody = {
      v: 2,
      kind: "machine",
      mesh: "-",
      inviter: "-",
      nonce: base64urlEncode(randomBytes(16)),
      hostId: id.hostId,
      signPub,
      noisePub,
      name,
      hcId: id.hostId,
    };
    const card = signCard(cardBody, id.sign.secretKey);
    const foundBody: RecordBody = {
      v: 2,
      type: "found",
      mesh: "-",
      by: signPub,
      n: 1,
      prev: [],
      at: new Date().toISOString(),
      subject: { card },
    };
    const found = signRecord(foundBody, id.sign.secretKey);
    this.records = [found];
    this.persist();
    return this.summary();
  }

  /** Creates a self-signed CardBody for this machine to join another mesh. */
  createJoinCard(meshId: string, inviterSignPub: string, name?: string): Signed {
    const id = this.store.hostIdentity;
    const cardBody: CardBody = {
      v: 2,
      kind: "machine",
      mesh: meshId,
      inviter: inviterSignPub,
      nonce: base64urlEncode(randomBytes(16)),
      hostId: id.hostId,
      signPub: base64urlEncode(id.sign.publicKey),
      noisePub: base64urlEncode(id.noise.publicKey),
      name: sanitizeMeshName(name?.trim() || this.store.deviceName),
      hcId: id.hostId,
    };
    return signCard(cardBody, id.sign.secretKey);
  }

  /** Admits a signed member card (e.g. from a peer Windows PC or Mac) into this mesh. */
  admitCard(card: Signed): MeshLedgerSummary {
    if (this.records.length === 0) this.foundMesh();
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const body: RecordBody = {
      v: 2,
      type: "admit",
      mesh: this.meshId()!,
      by: mySignPub,
      n: this.nextCounter(mySignPub),
      prev: this.heads(),
      at: new Date().toISOString(),
      subject: { card },
    };
    const record = signRecord(body, id.sign.secretKey);
    this.appendVerified([record]);
    return this.summary();
  }

  /** Merges incoming gossip records through Doriterm's R3 door verifier. */
  mergeRecords(incoming: readonly Signed[]): { added: number; summary: MeshLedgerSummary } {
    const before = this.records.length;
    this.appendVerified(incoming);
    return { added: this.records.length - before, summary: this.summary() };
  }

  /**
   * Revokes a member by `signPub`. When `reason === "compromised"`, automatically gathers
   * and revokes every member transitively admitted by `signPub` (subtree revocation).
   */
  revokeMember(signPub: string, reason: RevokeReason = "revoke"): MeshLedgerSummary {
    if (this.records.length === 0) throw new Error("Mesh has not been founded yet");
    const view = viewOf(this.records);
    if (!view.members.has(signPub)) {
      throw new Error("Member is not currently active in the mesh");
    }
    const targets = new Set<string>([signPub]);
    if (reason === "compromised") {
      // BFS over admitter lineage to include every downstream machine admitted by the compromised key
      let changed = true;
      while (changed) {
        changed = false;
        for (const member of view.members) {
          if (targets.has(member)) continue;
          const admitter = view.admitter.get(member);
          if (admitter && targets.has(admitter)) {
            targets.add(member);
            changed = true;
          }
        }
      }
    }
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const body: RecordBody = {
      v: 2,
      type: "revoke",
      mesh: this.meshId()!,
      by: mySignPub,
      n: this.nextCounter(mySignPub),
      prev: this.heads(),
      at: new Date().toISOString(),
      subject: { signPubs: [...targets], reason },
    };
    const record = signRecord(body, id.sign.secretKey);
    this.appendVerified([record]);
    return this.summary();
  }

  renameMember(signPub: string, newName: string): MeshLedgerSummary {
    if (this.records.length === 0) throw new Error("Mesh has not been founded yet");
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const body: RecordBody = {
      v: 2,
      type: "name",
      mesh: this.meshId()!,
      by: mySignPub,
      n: this.nextCounter(mySignPub),
      prev: this.heads(),
      at: new Date().toISOString(),
      subject: { signPub, name: sanitizeMeshName(newName) },
    };
    const record = signRecord(body, id.sign.secretKey);
    this.appendVerified([record]);
    return this.summary();
  }

  /** Resets the local mesh ledger (leave mesh). */
  leaveMesh(): MeshLedgerSummary {
    this.records = [];
    this.persist();
    return this.summary();
  }

  summary(): MeshLedgerSummary {
    const id = this.store.hostIdentity;
    const mySignPub = base64urlEncode(id.sign.publicKey);
    const mid = this.meshId();
    if (!mid || this.records.length === 0) {
      return {
        founded: false,
        recordCount: 0,
        members: [],
        revoked: [],
      };
    }
    const view = viewOf(this.records);
    const members: MeshLedgerMember[] = [...view.members].map((signPub) => {
      const noisePub = view.noise.get(signPub);
      const fp = noisePub ? fingerprintOf(base64urlDecode(noisePub)) : "";
      const admitter = view.admitter.get(signPub);
      return {
        signPub,
        hostId: hostIdOf(base64urlDecode(signPub)),
        name: view.name.get(signPub) ?? signPub.slice(0, 8),
        fingerprint: fp,
        ...(admitter ? { admitter } : {}),
        isSelf: signPub === mySignPub,
      };
    });
    return {
      founded: true,
      meshId: mid,
      recordCount: this.records.length,
      members,
      revoked: [...view.revoked],
    };
  }

  private meshId(): string | undefined {
    for (const rec of this.records) {
      const parsed = parseRecord(rec);
      if (parsed?.type === "found") return meshIdOf(rec);
    }
    return undefined;
  }

  private nextCounter(signPub: string): number {
    let max = 0;
    for (const rec of this.records) {
      const parsed = parseRecord(rec);
      if (parsed && parsed.by === signPub && parsed.n > max) max = parsed.n;
    }
    return max + 1;
  }

  private heads(): string[] {
    const referenced = new Set<string>();
    const allHashes: string[] = [];
    for (const rec of this.records) {
      allHashes.push(hashOf(rec));
      const parsed = parseRecord(rec);
      if (parsed) {
        for (const p of parsed.prev) referenced.add(p);
      }
    }
    return allHashes.filter((h) => !referenced.has(h));
  }

  private appendVerified(incoming: readonly Signed[]): void {
    const known = new Set(this.records.map((r) => hashOf(r)));
    const fresh = incoming.filter((r) => !known.has(hashOf(r)));
    if (fresh.length === 0) return;
    if (this.records.length === 0) {
      this.records = [...fresh];
      this.persist();
      return;
    }
    const merged = mergeAtDoor(this.records, [], fresh);
    if (merged.added.length > 0) {
      this.records = [...merged.stored];
      this.persist();
    }
  }

  private load(): Signed[] {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedLedger>;
      if (parsed.version === 1 && Array.isArray(parsed.records)) {
        return parsed.records.filter(
          (r): r is Signed =>
            Boolean(r) && typeof r.body === "string" && typeof r.sig === "string",
        );
      }
    } catch {
      // fresh ledger
    }
    return [];
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, records: this.records }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(tmp, this.filePath);
  }
}

function sanitizeMeshName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^[^a-z0-9]+/gu, "")
    .slice(0, 32);
  return cleaned || "peacock-host";
}
