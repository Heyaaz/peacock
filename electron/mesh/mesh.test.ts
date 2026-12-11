import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setHostLanguage } from "../host-text.js";
import {
  createPairingOffer,
  generateHostIdentity,
  generateX25519,
  rawStaticKey,
  secureLink,
  SessionKind,
  type ByteLink,
  type Unsubscribe,
} from "../doriterm/crypto/index.js";
import { browsableAddressFromTyped, normalizeBrowsableUrl } from "./browser-pane-views.js";
import type { HcTransport } from "../herdr-core/connection.js";
import { byteLinkToHcTransport } from "./byte-link-transport.js";
import { PeacockHostUplink } from "./host-uplink.js";
import { MeshLedgerService } from "./mesh-ledger.js";
import { MeshStore } from "./mesh-store.js";
import { Osc7501Scanner } from "./osc-7501.js";
import { RemoteMachineManager } from "./remote-machine-manager.js";

function createMemoryLinkPair(): [ByteLink, ByteLink] {
  const makeEnd = () => {
    const dataListeners = new Set<(bytes: Uint8Array) => void>();
    const closeListeners = new Set<(error: Error | undefined) => void>();
    let closed = false;
    let peer: ReturnType<typeof makeEnd> | undefined;

    const end: ByteLink & {
      connectPeer: (other: ReturnType<typeof makeEnd>) => void;
      deliver: (bytes: Uint8Array) => void;
      deliverClose: (error: Error | undefined) => void;
    } = {
      connectPeer(other) {
        peer = other;
      },
      deliver(bytes) {
        if (closed) return;
        for (const fn of [...dataListeners]) fn(bytes);
      },
      deliverClose(error) {
        if (closed) return;
        closed = true;
        for (const fn of [...closeListeners]) fn(error);
      },
      send(bytes) {
        if (closed || !peer) throw new Error("closed");
        const copy = bytes.slice();
        queueMicrotask(() => peer?.deliver(copy));
      },
      onData(listener): Unsubscribe {
        dataListeners.add(listener);
        return () => dataListeners.delete(listener);
      },
      onClose(listener): Unsubscribe {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close() {
        if (closed) return;
        closed = true;
        queueMicrotask(() => {
          for (const fn of [...closeListeners]) fn(undefined);
          peer?.deliverClose(undefined);
        });
      },
    };
    return end;
  };
  const a = makeEnd();
  const b = makeEnd();
  a.connectPeer(b);
  b.connectPeer(a);
  return [a, b];
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "peacock-mesh-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setHostLanguage("ko");
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MeshStore", () => {
  it("persists identities, remote machines, and guards against silent key rotation", () => {
    const dir = makeTempDir();
    const store1 = new MeshStore(dir);
    const hostId1 = store1.hostIdentity.hostId;
    const remoteHost = generateHostIdentity();

    const saved = store1.upsertMachine({
      hostId: remoteHost.hostId,
      name: "Home Windows PC",
      noiseStaticPub: remoteHost.noise.publicKey,
      signPub: remoteHost.sign.publicKey,
      relayUrl: "https://relay.example.com",
    });

    // Reload from disk
    const store2 = new MeshStore(dir);
    expect(store2.hostIdentity.hostId).toBe(hostId1);
    expect(store2.getMachine(saved.id)?.name).toBe("Home Windows PC");

    // Different key without replace must throw
    const otherKey = generateX25519().publicKey;
    expect(() =>
      store2.upsertMachine({
        hostId: remoteHost.hostId,
        name: "Home Windows PC",
        noiseStaticPub: otherKey,
        relayUrl: "https://relay.example.com",
      }),
    ).toThrow(/different key/u);

    // With replace: true it succeeds
    store2.upsertMachine({
      hostId: remoteHost.hostId,
      name: "Home Windows PC (repaired)",
      noiseStaticPub: otherKey,
      relayUrl: "https://relay.example.com",
      replace: true,
    });
    expect(store2.getMachine(saved.id)?.name).toBe("Home Windows PC (repaired)");
  });
});

describe("MeshStore relay address (#293)", () => {
  const LEGACY = "https://relay-doriface.omo.dev";
  const stateFile = (dir: string) => path.join(dir, "doriterm-mesh.json");

  /** Rewrites a store's file the way an older build left it: no clearing marker, and this uplink. */
  function writeLegacyState(dir: string, uplink: { enabled: boolean; relayUrl: string }): void {
    const state = JSON.parse(readFileSync(stateFile(dir), "utf8")) as Record<string, unknown>;
    delete state.legacyDefaultRelayCleared;
    state.hostUplink = uplink;
    writeFileSync(stateFile(dir), JSON.stringify(state));
  }

  it("starts without a relay address and keeps an empty one empty", () => {
    const dir = makeTempDir();
    const store = new MeshStore(dir);
    expect(store.hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
    store.setHostUplinkConfig({ enabled: false, relayUrl: "   " });
    expect(store.hostUplinkConfig.relayUrl).toBe("");
    store.setHostUplinkConfig({ relayUrl: " http://100.64.0.1:8787 " });
    expect(store.hostUplinkConfig.relayUrl).toBe("http://100.64.0.1:8787");
    expect(new MeshStore(dir).hostUplinkConfig.relayUrl).toBe("http://100.64.0.1:8787");
  });

  it("clears the old default relay from an uplink that is off", () => {
    for (const stored of [LEGACY, `${LEGACY}/`, LEGACY.toUpperCase()]) {
      const dir = makeTempDir();
      new MeshStore(dir);
      writeLegacyState(dir, { enabled: false, relayUrl: stored });
      expect(new MeshStore(dir).hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
      expect((JSON.parse(readFileSync(stateFile(dir), "utf8")) as { hostUplink: unknown }).hostUplink).toEqual({
        enabled: false,
        relayUrl: "",
      });
    }
  });

  it("clears the old default from an uplink that is on too, switches it off, and keeps that to say once", () => {
    const dir = makeTempDir();
    new MeshStore(dir);
    writeLegacyState(dir, { enabled: true, relayUrl: `${LEGACY}/` });
    const migrated = new MeshStore(dir);
    expect(migrated.hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
    expect(migrated.legacyRelaySwitchedOff).toBe(true);
    // Not seen yet: still there after a restart, and nothing starts the uplink.
    const restarted = new MeshStore(dir);
    expect(restarted.hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
    expect(restarted.legacyRelaySwitchedOff).toBe(true);
    restarted.dismissLegacyRelayNotice();
    expect(restarted.legacyRelaySwitchedOff).toBe(false);
    expect(new MeshStore(dir).legacyRelaySwitchedOff).toBe(false);
  });

  it("has nothing to say for an uplink that was off, or once it is switched back on", () => {
    const off = makeTempDir();
    new MeshStore(off);
    writeLegacyState(off, { enabled: false, relayUrl: LEGACY });
    expect(new MeshStore(off).legacyRelaySwitchedOff).toBe(false);

    const on = makeTempDir();
    new MeshStore(on);
    writeLegacyState(on, { enabled: true, relayUrl: LEGACY });
    const store = new MeshStore(on);
    store.setHostUplinkConfig({ relayUrl: "http://100.64.0.1:8787" });
    expect(store.legacyRelaySwitchedOff).toBe(true);
    store.setHostUplinkConfig({ enabled: true });
    expect(store.legacyRelaySwitchedOff).toBe(false);
    expect(new MeshStore(on).legacyRelaySwitchedOff).toBe(false);
  });

  it("keeps any other address, on or off", () => {
    for (const enabled of [true, false]) {
      const own = makeTempDir();
      new MeshStore(own);
      writeLegacyState(own, { enabled, relayUrl: "http://100.64.0.1:8787" });
      const store = new MeshStore(own);
      expect(store.hostUplinkConfig).toEqual({ enabled, relayUrl: "http://100.64.0.1:8787" });
      expect(store.legacyRelaySwitchedOff).toBe(false);
    }
  });

  it("clears the old default once, so the same address typed in later is kept", () => {
    const dir = makeTempDir();
    new MeshStore(dir);
    writeLegacyState(dir, { enabled: false, relayUrl: LEGACY });
    const migrated = new MeshStore(dir);
    expect(migrated.hostUplinkConfig.relayUrl).toBe("");

    migrated.setHostUplinkConfig({ relayUrl: LEGACY });
    expect(new MeshStore(dir).hostUplinkConfig.relayUrl).toBe(LEGACY);
  });

  it("leaves a paired machine's own relay alone", () => {
    const dir = makeTempDir();
    const store = new MeshStore(dir);
    const remote = generateHostIdentity();
    const saved = store.upsertMachine({
      hostId: remote.hostId,
      name: "Home",
      noiseStaticPub: remote.noise.publicKey,
      relayUrl: LEGACY,
    });
    writeLegacyState(dir, { enabled: true, relayUrl: LEGACY });
    const reloaded = new MeshStore(dir);
    expect(reloaded.hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
    expect(reloaded.getMachine(saved.id)?.relayUrl).toBe(LEGACY);
  });
});

describe("a missing relay address (#293)", () => {
  const MESSAGE = "중계 서버 주소를 먼저 입력해 주세요.";

  function emptyUplink(): { store: MeshStore; uplink: PeacockHostUplink; manager: RemoteMachineManager } {
    const store = new MeshStore(makeTempDir());
    const uplink = new PeacockHostUplink({
      store,
      openLocalHc: () => Promise.reject(new Error("no local herdr-core in this test")),
      log: () => {},
    });
    return { store, uplink, manager: new RemoteMachineManager(store, { log: () => {} }) };
  }

  it("refuses to switch the host uplink on, and leaves it off", () => {
    const { store, uplink } = emptyUplink();
    expect(() => uplink.setConfig(true)).toThrow(MESSAGE);
    expect(() => uplink.setConfig(true, "  ")).toThrow(MESSAGE);
    expect(store.hostUplinkConfig).toEqual({ enabled: false, relayUrl: "" });
    expect(uplink.state()).toMatchObject({ enabled: false, status: "stopped", relayUrl: "" });
  });

  it("says so in English when the host language is English", () => {
    const { uplink } = emptyUplink();
    setHostLanguage("en");
    expect(() => uplink.setConfig(true)).toThrow("Enter a relay server address first.");
  });

  it("lets the uplink be switched off, or an address be saved without switching it on", () => {
    const { store, uplink } = emptyUplink();
    expect(uplink.setConfig(false)).toMatchObject({ enabled: false, status: "stopped" });
    expect(uplink.setConfig(false, "http://100.64.0.1:8787")).toMatchObject({
      enabled: false,
      status: "stopped",
      relayUrl: "http://100.64.0.1:8787",
    });
    expect(store.hostUplinkConfig.relayUrl).toBe("http://100.64.0.1:8787");
  });

  it("does not start an uplink that was left on with no address", () => {
    const { store, uplink } = emptyUplink();
    store.setHostUplinkConfig({ enabled: true });
    uplink.startIfEnabled();
    expect(uplink.state().status).toBe("stopped");
  });

  it("refuses to issue a pairing offer, and does not switch the uplink on to do it", async () => {
    const { store, uplink } = emptyUplink();
    await expect(uplink.issuePairing()).rejects.toThrow(MESSAGE);
    expect(store.hostUplinkConfig.enabled).toBe(false);
    expect(uplink.state().pairing).toBeUndefined();
  });

  it("refuses to look a code up or pair by it, before it looks at the code", async () => {
    const { manager } = emptyUplink();
    await expect(manager.lookupCode("XVH2-ABCD")).rejects.toThrow(MESSAGE);
    await expect(manager.lookupCode("not a code")).rejects.toThrow(MESSAGE);
    await expect(manager.lookupCode("XVH2-ABCD", "   ")).rejects.toThrow(MESSAGE);
    await expect(manager.pairByCode({ code: "XVH2-ABCD", fingerprint: "x" })).rejects.toThrow(MESSAGE);
  });
});

describe("the host's open sessions (#292)", () => {
  /** A local herdr-core that never answers and never exits: the session stays open until a side closes it. */
  function quietHc(): HcTransport {
    return {
      readable: { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined) }) },
      write: () => undefined,
      exited: new Promise(() => undefined),
      kill: () => undefined,
    };
  }

  it("names the paired device behind each open session, and marks it seen when the session ends", async () => {
    const store = new MeshStore(makeTempDir());
    const uplink = new PeacockHostUplink({ store, openLocalHc: async () => quietHc(), log: () => {} });
    const device = generateX25519();
    const paired = store.addOrUpdatePairedDevice(device.publicKey, "Work browser");
    const other = store.addOrUpdatePairedDevice(generateX25519().publicKey, "Old phone");
    expect(uplink.state().activeDeviceIds).toEqual([]);

    const [clientRaw, hostRaw] = createMemoryLinkPair();
    const host = store.hostIdentity;
    const handled = (uplink as unknown as { handleSession(link: ByteLink): Promise<void> }).handleSession(hostRaw);
    const client = await secureLink(clientRaw, {
      role: "initiator",
      hostId: host.hostId,
      staticKey: rawStaticKey(device),
      remoteStatic: host.noise.publicKey,
    });
    await handled;
    expect(uplink.state()).toMatchObject({ activeSessions: 1, activeDeviceIds: [paired.id] });
    expect(uplink.state().activeDeviceIds).not.toContain(other.id);

    const seenAtStart = store.listPairedDevices().find((entry) => entry.id === paired.id)?.lastSeenAt;
    expect(seenAtStart).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(uplink.state()).toMatchObject({ activeSessions: 0, activeDeviceIds: [] });
    const seenAtEnd = store.listPairedDevices().find((entry) => entry.id === paired.id)?.lastSeenAt;
    expect(Date.parse(seenAtEnd!)).toBeGreaterThan(Date.parse(seenAtStart!));
    uplink.dispose();
  });
});

describe("Doriterm E2EE Noise handshake + HcTransport bridge", () => {
  it("completes link pairing (IKpsk2) and transfers encrypted bytes via byteLinkToHcTransport", async () => {
    const host = generateHostIdentity();
    const device = generateX25519();
    const offer = createPairingOffer();
    const [clientRaw, hostRaw] = createMemoryLinkPair();

    const hostPromise = secureLink(hostRaw, {
      role: "responder",
      hostId: host.hostId,
      staticKey: rawStaticKey(host.noise),
      authorize: (hello) => {
        if (hello.kind === SessionKind.PairLink) {
          return { accept: true, secret: { mode: "link", linkSecret: offer.linkSecret } };
        }
        return { accept: false };
      },
    });

    const clientPromise = secureLink(clientRaw, {
      role: "initiator",
      hostId: host.hostId,
      staticKey: rawStaticKey(device),
      remoteStatic: host.noise.publicKey,
      pairing: { mode: "link", linkSecret: offer.linkSecret, name: "Peacock Test Mac" },
    });

    const [clientSecured, hostSecured] = await Promise.all([clientPromise, hostPromise]);
    const transport = byteLinkToHcTransport(clientSecured);

    const expected = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');
    hostSecured.send(expected);

    const iterator = transport.readable[Symbol.asyncIterator]();
    const received = await iterator.next();
    expect(received.done).toBe(false);
    expect(new TextDecoder().decode(received.value)).toBe(
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n',
    );

    transport.kill();
    hostSecured.close();
  });
});

describe("BrowserPane URL guard", () => {
  it("normalizes http/https/localhost URLs and rejects unsafe schemes", () => {
    expect(normalizeBrowsableUrl("https://terminal.dori.bot/#top")).toBe("https://terminal.dori.bot/#top");
    expect(normalizeBrowsableUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeBrowsableUrl("example.com")).toBe("https://example.com/");
    expect(normalizeBrowsableUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeBrowsableUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowsableUrl("data:text/html,hi")).toBeNull();
  });

  it("refuses text that is not an address where a page navigates on its own, rather than searching it", () => {
    expect(normalizeBrowsableUrl("react hooks")).toBeNull();
    expect(normalizeBrowsableUrl("blob:https://example.com/1234")).toBeNull();
  });

  it("sends typed words to a search and still refuses the schemes the pane may not load (#274)", () => {
    expect(browsableAddressFromTyped("react hooks")).toBe("https://www.google.com/search?q=react%20hooks");
    expect(browsableAddressFromTyped("example.com")).toBe("https://example.com/");
    expect(browsableAddressFromTyped("localhost:5173")).toBe("http://localhost:5173/");
    expect(browsableAddressFromTyped("devbox:3000")).toBe("https://devbox:3000/");
    expect(browsableAddressFromTyped("https://terminal.dori.bot/#top")).toBe("https://terminal.dori.bot/#top");
    expect(browsableAddressFromTyped("file:///etc/passwd")).toBeNull();
    expect(browsableAddressFromTyped("javascript:alert(1)")).toBeNull();
    expect(browsableAddressFromTyped("data:text/html,hi")).toBeNull();
    expect(browsableAddressFromTyped("   ")).toBeNull();
  });
});

describe("RemoteMachineManager code pairing relay", () => {
  it("looks a typed code up on the host uplink's relay when no relay is given", async () => {
    const { createServer } = await import("node:http");
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;
    const dir = mkdtempSync(path.join(tmpdir(), "peacock-mesh-code-relay-"));
    try {
      const store = new MeshStore(dir);
      store.setHostUplinkConfig({ relayUrl: `http://127.0.0.1:${port}` });
      const manager = new RemoteMachineManager(store, { log: () => {} });
      await expect(manager.lookupCode("XVH2-ABCD")).rejects.toThrow(/No host is currently pairing/);
      await expect(manager.pairByCode({ code: "XVH2-ABCD", fingerprint: "x" })).rejects.toThrow(/No host|pairing/);
      expect(hits).toEqual(["/v1/pair/XVH", "/v1/pair/XVH"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RemoteMachineManager local file viewer", () => {
  it("lists directory entries and reads text/markdown files", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "hello.ts"), "export const x = 42;\n");
    writeFileSync(path.join(dir, "README.md"), "# Title\n");

    const store = new MeshStore(dir);
    const manager = new RemoteMachineManager(store);

    const listed = await manager.listFiles(undefined, dir);
    expect(listed.entries.some((e) => e.name === "hello.ts")).toBe(true);
    expect(listed.entries.some((e) => e.name === "README.md")).toBe(true);

    const tsFile = await manager.readFile(undefined, path.join(dir, "hello.ts"));
    expect(tsFile.kind).toBe("text");
    expect(tsFile.text).toContain("export const x = 42;");

    const mdFile = await manager.readFile(undefined, path.join(dir, "README.md"));
    expect(mdFile.kind).toBe("markdown");
  });
});

describe("MeshLedgerService (Doriterm packages/mesh R3 engine)", () => {
  it("founds a mesh, admits a signed peer card, and revokes with --compromised", () => {
    const founderDir = makeTempDir();
    const peerDir = makeTempDir();
    const founderStore = new MeshStore(founderDir);
    const peerStore = new MeshStore(peerDir);

    const founderLedger = new MeshLedgerService(founderDir, founderStore);
    const peerLedger = new MeshLedgerService(peerDir, peerStore);

    const founded = founderLedger.foundMesh("MacBook-Air");
    expect(founded.founded).toBe(true);
    expect(founded.meshId).toHaveLength(26);
    expect(founded.members).toHaveLength(1);

    const founderSignPub = founded.members[0]!.signPub;
    const peerCard = peerLedger.createJoinCard(founded.meshId!, founderSignPub, "Home-Windows");
    const afterAdmit = founderLedger.admitCard(peerCard);
    expect(afterAdmit.members).toHaveLength(2);
    expect(afterAdmit.members.some((m) => m.name === "home-windows")).toBe(true);

    // Peer merges founder's gossip records and sees identical 2-member view
    const merged = peerLedger.mergeRecords(founderLedger.allRecords);
    expect(merged.added).toBe(2);
    expect(merged.summary.members).toHaveLength(2);

    // Founder revokes peer with --compromised
    const peerMember = afterAdmit.members.find((m) => !m.isSelf)!;
    const afterRevoke = founderLedger.revokeMember(peerMember.signPub, "compromised");
    expect(afterRevoke.members).toHaveLength(1);
    expect(afterRevoke.revoked).toContain(peerMember.signPub);
  });
});

describe("Osc7501Scanner", () => {
  it("parses JSON, key=value, and split-chunk OSC 7501 sequences", () => {
    const scanner = new Osc7501Scanner();
    const r1 = scanner.feed('hello \x1b]7501;{"state":"needs_you","msg":"Approve deploy?","app":"OmO"}\x07 world');
    expect(r1).toEqual([{ state: "needs_you", msg: "Approve deploy?", app: "OmO" }]);

    // Split across two chunks with ST terminator
    expect(scanner.feed("prefix \x1b]7501;state=wor")).toEqual([]);
    const r2 = scanner.feed("king;title=Tests\x1b\\ suffix");
    expect(r2).toEqual([{ state: "working", title: "Tests" }]);

    const r3 = scanner.feed("\x1b]7501;done\x07");
    expect(r3).toEqual([{ state: "done" }]);
  });
});
