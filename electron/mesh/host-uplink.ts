import type { HostUplinkState, MeshPairingOfferView } from "../../shared/mesh-ipc.js";
import {
  buildPairingDeepLink,
  buildPairingUrl,
  CloseCode,
  createPairingOffer,
  DEFAULT_PAIRING_WEB_ORIGIN,
  fingerprintOf,
  formatPairingCode,
  PairingGuard,
  pairingSlotOf,
  rawStaticKey,
  secureLink,
  SessionKind,
  type ClientHello,
  type PairingOffer,
} from "../doriterm/crypto/index.js";
import {
  ed25519Signer,
  systemWakeClock,
  Uplink,
  type SessionLink,
  type UplinkState,
} from "../doriterm/relay-client/index.js";
import type { HcTransport } from "../herdr-core/connection.js";
import { bridgeSecureLinkToHcTransport } from "./byte-link-transport.js";
import type { MeshStore } from "./mesh-store.js";
import { requireRelayUrl } from "./relay-required.js";

export interface PeacockHostUplinkOptions {
  store: MeshStore;
  /** Opens a fresh `hc connect` byte transport to this Mac's local herdr-core. */
  openLocalHc: () => Promise<HcTransport>;
  log?: (message: string) => void;
}

interface ActiveSession {
  devicePub?: Uint8Array;
  close: () => void;
}

/**
 * Exposes this Mac's local herdr-core over the Doriterm E2EE Relay using Noise IK / IKpsk2.
 * Any Doriterm client (Windows/Linux/Mac doriface-host, another Peacock, or phone PWA)
 * can pair via QR link or 8-char CPace code + fingerprint without Tailscale or open ports.
 */
export class PeacockHostUplink {
  private readonly store: MeshStore;
  private readonly openLocalHc: () => Promise<HcTransport>;
  private readonly log: (message: string) => void;
  private pairingGuard?: PairingGuard;
  private uplink?: Uplink;
  private starting?: Promise<void>;
  private status: HostUplinkState["status"] = "stopped";
  private lastError?: string;
  private currentOffer?: PairingOffer;
  private offerTimer?: ReturnType<typeof setTimeout>;
  private readonly activeSessions = new Set<ActiveSession>();

  constructor(options: PeacockHostUplinkOptions) {
    this.store = options.store;
    this.openLocalHc = options.openLocalHc;
    this.log = options.log ?? ((msg) => console.log(`peacock-mesh-uplink: ${msg}`));
  }

  startIfEnabled(): void {
    const cfg = this.store.hostUplinkConfig;
    // An enabled uplink with no address (a hand-edited file) has nowhere to connect; it waits for one.
    if (cfg.enabled && cfg.relayUrl !== "") void this.start(cfg.relayUrl);
  }

  /**
   * Turning the uplink on needs a relay, the one given or the one already stored, and throws before it changes
   * anything when there is none. Turning it off, or only saving an address, does not.
   */
  setConfig(enabled: boolean, relayUrl?: string): HostUplinkState {
    if (enabled) requireRelayUrl(relayUrl ?? this.store.hostUplinkConfig.relayUrl);
    const next = this.store.setHostUplinkConfig({
      enabled,
      ...(relayUrl !== undefined ? { relayUrl } : {}),
    });
    this.stop();
    if (next.enabled) {
      void this.start(next.relayUrl);
    }
    return this.state();
  }

  async issuePairing(): Promise<HostUplinkState> {
    const cfg = this.store.hostUplinkConfig;
    // Checked before the uplink is switched on below, so a missing address leaves it off.
    requireRelayUrl(cfg.relayUrl);
    if (!cfg.enabled) {
      this.store.setHostUplinkConfig({ enabled: true });
      await this.start(cfg.relayUrl);
    } else if (!this.uplink) {
      await this.start(cfg.relayUrl);
    }
    const identity = this.store.hostIdentity;
    const offer = createPairingOffer();
    this.currentOffer = offer;
    this.pairingGuard = new PairingGuard(offer);
    if (this.offerTimer) clearTimeout(this.offerTimer);
    const ttlMs = Math.max(1000, offer.expiresAt - Date.now());
    this.offerTimer = setTimeout(() => {
      if (this.currentOffer === offer) void this.clearPairing();
    }, ttlMs);
    this.offerTimer.unref?.();

    if (this.uplink) {
      try {
        await this.uplink.registerPairSlot(
          pairingSlotOf(offer.code),
          identity.noise.publicKey,
          offer.expiresAt,
        );
        this.lastError = undefined;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.log(`registerPairSlot failed: ${this.lastError}`);
      }
    }
    return this.state();
  }

  async clearPairing(): Promise<HostUplinkState> {
    if (this.offerTimer) {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
    }
    const slot = this.currentOffer ? pairingSlotOf(this.currentOffer.code) : undefined;
    this.currentOffer = undefined;
    this.pairingGuard = undefined;
    if (this.uplink && slot) {
      await this.uplink.clearPairSlot(slot).catch(() => undefined);
    }
    return this.state();
  }

  revokeDevice(deviceId: string): HostUplinkState {
    const target = this.store.listPairedDevices().find((d) => d.id === deviceId);
    this.store.revokePairedDevice(deviceId);
    if (target) {
      for (const session of [...this.activeSessions]) {
        if (session.devicePub) {
          const fp = fingerprintOf(session.devicePub);
          if (fp === this.store.fingerprintForEncodedKey(target.publicKey)) {
            session.close();
          }
        }
      }
    }
    return this.state();
  }

  state(): HostUplinkState {
    const cfg = this.store.hostUplinkConfig;
    const identity = this.store.hostIdentity;
    const fp = fingerprintOf(identity.noise.publicKey);
    const offer = this.currentOffer && this.currentOffer.expiresAt > Date.now() ? this.currentOffer : undefined;
    const pairing: MeshPairingOfferView | undefined = offer
      ? {
          hostId: identity.hostId,
          fingerprint: fp,
          code: formatPairingCode(offer.code),
          deepLink: buildPairingDeepLink({
            hostId: identity.hostId,
            noiseStaticPub: identity.noise.publicKey,
            signPub: identity.sign.publicKey,
            linkSecret: offer.linkSecret,
            relayUrl: cfg.relayUrl,
          }),
          qrLink: buildPairingUrl({
            webOrigin: DEFAULT_PAIRING_WEB_ORIGIN,
            hostId: identity.hostId,
            noiseStaticPub: identity.noise.publicKey,
            signPub: identity.sign.publicKey,
            linkSecret: offer.linkSecret,
            relayUrl: cfg.relayUrl,
          }),
          relayUrl: cfg.relayUrl,
          expiresAt: new Date(offer.expiresAt).toISOString(),
        }
      : undefined;

    return {
      enabled: cfg.enabled,
      status: this.status,
      hostId: identity.hostId,
      fingerprint: fp,
      relayUrl: cfg.relayUrl,
      activeSessions: this.activeSessions.size,
      activeDeviceIds: this.activeDeviceIds(),
      ...(pairing ? { pairing } : {}),
      pairedDevices: this.store.listPairedDevices().map((d) => ({
        id: d.id,
        name: d.name,
        fingerprint: this.store.fingerprintForEncodedKey(d.publicKey),
        pairedAt: d.pairedAt,
        ...(d.lastSeenAt ? { lastSeenAt: d.lastSeenAt } : {}),
      })),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  dispose(): void {
    this.stop();
  }

  /** The paired devices behind the sessions open now, each once (a device may hold several). */
  private activeDeviceIds(): string[] {
    const ids = new Set<string>();
    for (const session of this.activeSessions) {
      const device = session.devicePub ? this.store.findPairedDeviceByKey(session.devicePub) : undefined;
      if (device) ids.add(device.id);
    }
    return [...ids];
  }

  private async start(relayUrl: string): Promise<void> {
    if (this.uplink) return;
    if (this.starting) return this.starting;
    const identity = this.store.hostIdentity;
    this.status = "connecting";
    this.lastError = undefined;
    this.starting = Uplink.start({
      relayUrl,
      signer: ed25519Signer(identity.sign.secretKey),
      wakeClock: systemWakeClock,
      onSession: (session: SessionLink) => void this.handleSession(session),
      onState: (next: UplinkState) => this.handleUplinkState(next),
    })
      .then((uplink) => {
        this.uplink = uplink;
      })
      .catch((error: unknown) => {
        this.status = "error";
        this.lastError = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.starting = undefined;
      });
    await this.starting;
  }

  private stop(): void {
    if (this.offerTimer) {
      clearTimeout(this.offerTimer);
      this.offerTimer = undefined;
    }
    this.currentOffer = undefined;
    this.pairingGuard = undefined;
    for (const active of [...this.activeSessions]) {
      active.close();
    }
    this.activeSessions.clear();
    if (this.uplink) {
      this.uplink.stop();
      this.uplink = undefined;
    }
    this.status = "stopped";
  }

  private handleUplinkState(next: UplinkState): void {
    if (next.state === "connecting") {
      this.status = "connecting";
    } else if (next.state === "answered") {
      this.status = "connected";
      this.lastError = undefined;
      if (this.currentOffer && this.currentOffer.expiresAt > Date.now() && this.uplink) {
        const identity = this.store.hostIdentity;
        void this.uplink
          .registerPairSlot(
            pairingSlotOf(this.currentOffer.code),
            identity.noise.publicKey,
            this.currentOffer.expiresAt,
          )
          .catch(() => undefined);
      }
    } else if (next.state === "waiting") {
      this.status = "error";
      this.lastError = next.reason || `Relay disconnected (${next.code}), retrying...`;
    } else if (next.state === "stopped") {
      this.status = "stopped";
    }
  }

  private async handleSession(link: SessionLink): Promise<void> {
    const identity = this.store.hostIdentity;
    let pairedKind: SessionKind | undefined;
    let pairedName: string | undefined;
    const guardAtStart = this.pairingGuard;

    try {
      const secured = await secureLink(link, {
        role: "responder",
        hostId: identity.hostId,
        staticKey: rawStaticKey(identity.noise),
        recordBatching: true,
        authorize: (hello: ClientHello) => {
          if (hello.kind === SessionKind.Session) {
            const known = this.store.findPairedDeviceByKey(hello.remoteStatic);
            if (!known) {
              return { accept: false, closeCode: CloseCode.UnknownDevice, reason: "device not paired" };
            }
            this.store.touchPairedDevice(hello.remoteStatic);
            return { accept: true };
          }
          if (hello.kind === SessionKind.PairLink || hello.kind === SessionKind.PairCode) {
            const offer = guardAtStart?.claim();
            if (!offer) {
              return { accept: false, closeCode: CloseCode.UnknownDevice, reason: "no open pairing offer" };
            }
            pairedKind = hello.kind;
            pairedName = hello.name;
            return {
              accept: true,
              secret:
                hello.kind === SessionKind.PairLink
                  ? { mode: "link", linkSecret: offer.linkSecret }
                  : { mode: "code", code: offer.code },
            };
          }
          return { accept: false, closeCode: CloseCode.UnknownDevice, reason: "unsupported session kind" };
        },
      });

      if (pairedKind === SessionKind.PairLink || pairedKind === SessionKind.PairCode) {
        if (!guardAtStart?.use()) {
          secured.close();
          return;
        }
        this.store.addOrUpdatePairedDevice(secured.remoteStatic, pairedName ?? "Remote device");
        this.log(`paired new device: ${pairedName ?? "Remote device"}`);
        if (this.currentOffer) {
          void this.clearPairing();
        }
      }

      const hcTransport = await this.openLocalHc();
      const active: ActiveSession = {
        devicePub: secured.remoteStatic,
        close: () => undefined,
      };
      const closeBridge = bridgeSecureLinkToHcTransport(secured, hcTransport);
      active.close = () => {
        this.activeSessions.delete(active);
        closeBridge();
      };
      this.activeSessions.add(active);
      secured.onClose(() => {
        this.activeSessions.delete(active);
        // Last seen when it left, so 최근 접속 counts from the end of a long session, not its start.
        this.store.touchPairedDevice(secured.remoteStatic);
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.log(`incoming E2EE session rejected/closed: ${msg}`);
      try {
        link.close();
      } catch {
        // ignore
      }
    }
  }
}
