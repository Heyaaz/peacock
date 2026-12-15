import { base64urlDecode, base64urlEncode, CloseCode, hostIdOf, PAIRING_TTL_MS } from "../../crypto/index.js";
import { door } from "../door.js";
import { hashOf, memberCardOf, meshIdOf, parseRecord, signCard } from "../records/codec.js";
import { MAX_RECORDS, type MemberKind, type Signed } from "../records/types.js";
import { viewOf } from "../view/engine.js";
import { cardBodyFor, type MemberIdentity, type OwnCard } from "./card.js";
import { inviteKindOf, type MeshInvite } from "./invite.js";
import type { MeshLine, MeshLines } from "./lines.js";
import { byDeadline, JoinRefused } from "./refused.js";

export interface JoinerContext {
  readonly invite: MeshInvite;
  readonly identity: MemberIdentity;
  readonly own: OwnCard;
  readonly kind?: MemberKind | undefined;
  readonly dialed: { readonly hostId: string; readonly noisePub: Uint8Array };
  readonly deadline: number;
  readonly adopt: (records: readonly Signed[]) => boolean | Promise<boolean>;
  readonly log: (line: string) => void;
}

export const JOIN_DEADLINE_MS = PAIRING_TTL_MS + 60_000;

export type Offer = Extract<MeshLine, { t: "offer" }>;

export interface WelcomeContext {
  readonly identity: {
    readonly sign: { readonly publicKey: Uint8Array };
    readonly noisePub: Uint8Array;
  };
  readonly kind?: MemberKind | undefined;
  readonly dialed: JoinerContext["dialed"];
}

async function welcome(lines: MeshLines, records: Signed[] = []): Promise<readonly Signed[]> {
  const line = await lines.next();
  if (line.t === "done") {
    lines.expect();
    return records;
  }
  if (line.t === "refused") throw new JoinRefused(`the inviting member refused: ${line.reason}`);
  if (line.t !== "records") throw new JoinRefused(`unexpected ${line.t} line in the welcome`);
  records.push(...line.records);
  if (records.length > MAX_RECORDS) return tooLarge(lines, "the welcome holds more records than a mesh may");
  return welcome(lines, records);
}

function tooLarge(lines: MeshLines, reason: string): never {
  lines.close(CloseCode.CryptoFailure, reason);
  throw new JoinRefused(reason);
}

export function checkWelcome(records: readonly Signed[], offer: Offer, ctx: WelcomeContext): void {
  const stored: Signed[] = [];
  for (const record of records) {
    const verdict = door(record, stored);
    if (!verdict.ok) throw new JoinRefused(`the welcome's record ${hashOf(record)} was refused: ${verdict.reason}`);
    stored.push(record);
  }
  const founds = stored.filter((record) => parseRecord(record)?.type === "found");
  const [found] = founds;
  if (founds.length !== 1 || found === undefined) throw new JoinRefused("the welcome does not hold exactly one found");
  if (meshIdOf(found) !== offer.mesh) throw new JoinRefused("the welcome is for another mesh");
  const view = viewOf(stored);
  const byHash = new Map(stored.map((record) => [hashOf(record), record]));
  const governingCard = (signPub: string) => {
    const record = byHash.get(view.governing.get(signPub) ?? "");
    const body = record === undefined ? undefined : parseRecord(record);
    return body === undefined ? undefined : memberCardOf(body);
  };
  const inviter = offer.inviter;
  const inviterHost = hostIdOf(base64urlDecode(inviter));
  if (!view.members.has(inviter) || inviterHost !== ctx.dialed.hostId) {
    throw new JoinRefused("the dialed host is not the inviting member of this mesh");
  }
  if (governingCard(inviter)?.kind === "client") throw new JoinRefused("the inviting member is not a machine");
  if (view.noise.get(inviter) !== base64urlEncode(ctx.dialed.noisePub)) {
    throw new JoinRefused("the inviting member's key in the mesh is not the key this host dialed");
  }
  const self = base64urlEncode(ctx.identity.sign.publicKey);
  if (!view.members.has(self)) {
    throw new JoinRefused("the welcome does not admit this host with its own card");
  }
  if (view.noise.get(self) !== base64urlEncode(ctx.identity.noisePub)) {
    throw new JoinRefused("the welcome admits this host with another Noise key");
  }
  const own = governingCard(self);
  if ((own?.kind ?? "machine") !== (ctx.kind ?? "machine")) {
    throw new JoinRefused(`the welcome does not admit this member as a ${ctx.kind ?? "machine"}`);
  }
  if (ctx.kind === "client") {
    if (own?.devicePub !== base64urlEncode(ctx.identity.noisePub)) {
      throw new JoinRefused("the welcome admits this client with another device key");
    }
    const admitter = view.admitter.get(self);
    if (admitter === undefined || !view.members.has(admitter) || governingCard(admitter)?.kind === "client") {
      throw new JoinRefused("this client's admitting machine is no longer a member");
    }
  }
}

export async function runJoiner(lines: MeshLines, ctx: JoinerContext): Promise<string> {
  try {
    return await byDeadline(join(lines, ctx), ctx.deadline, "the inviting member did not welcome this host in time");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log(`mesh: join failed: ${reason}`);
    lines.refuse(CloseCode.UnknownDevice, reason);
    throw error instanceof JoinRefused ? error : new JoinRefused(reason, { cause: error });
  }
}

async function join(lines: MeshLines, ctx: JoinerContext): Promise<string> {
  const offer = await lines.next();
  if (offer.t === "refused") throw new JoinRefused(`the inviting member refused: ${offer.reason}`);
  if (offer.t !== "offer") throw new JoinRefused(`expected an offer, got ${offer.t}`);
  const placement = { mesh: offer.mesh, inviter: offer.inviter, nonce: offer.nonce, kind: ctx.kind };
  const body = cardBodyFor(ctx.identity, ctx.own, placement);
  lines.send({ t: "card", ...signCard(body, ctx.identity.sign.secretKey) });
  lines.expect("records", "done", "refused");
  const records = await welcome(lines);
  checkWelcome(records, offer, ctx);
  if (!(await ctx.adopt(records))) throw new JoinRefused("a mesh appeared on this member meanwhile");
  lines.detach();
  ctx.log(`mesh: joined mesh ${offer.mesh} via ${ctx.dialed.hostId} on a mesh ${inviteKindOf(ctx.invite)}`);
  return offer.mesh;
}
