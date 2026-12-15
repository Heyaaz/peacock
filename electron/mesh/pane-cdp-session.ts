/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/desktop/src/main/pane-cdp-session.ts
 */
import { CdpError, notFound, personHolds, routeOf } from "./pane-cdp-policy.js";

export interface PaneDebugger {
  sendCommand(method: string, params?: object, sessionId?: string): Promise<unknown>;
  on(event: "message", listener: DebuggerListener): void;
  off(event: "message", listener: DebuggerListener): void;
}

export type DebuggerListener = (
  event: unknown,
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
) => void;

export interface PaneTarget {
  url(): string;
  title(): string;
}

export interface PaneCdpControl {
  epoch(): number;
  held(): boolean;
  peacock(method: string, params: Record<string, unknown>): Promise<unknown>;
}

const UNHELD: PaneCdpControl = {
  epoch: () => 0,
  held: () => false,
  peacock: (method) => Promise.reject(notFound(method)),
};

const opaqueId = (): string => {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
};

type Emit = (message: Record<string, unknown>) => void;

export class PaneCdpSession {
  readonly #debugger: PaneDebugger;
  readonly #page: PaneTarget;
  readonly #emit: Emit;
  readonly #targetId = opaqueId();
  readonly #sessions = new Map<string, string>();
  readonly #nested = new Map<string, string>();
  readonly #parents = new Map<string, string>();
  readonly #control: PaneCdpControl;
  readonly #cuts = new Set<() => void>();
  readonly #listener: DebuggerListener;
  #discover = false;
  #closed = false;

  constructor(pane: PaneDebugger, page: PaneTarget, emit: Emit, control: PaneCdpControl = UNHELD) {
    this.#debugger = pane;
    this.#page = page;
    this.#emit = emit;
    this.#control = control;
    this.#listener = (_event, method, params, sessionId) => this.#deliver(method, params, sessionId);
    pane.on("message", this.#listener);
  }

  #info(): Record<string, unknown> {
    return {
      targetId: this.#targetId,
      type: "page",
      title: this.#page.title(),
      url: this.#page.url(),
      attached: this.#sessions.size > 0,
      canAccessOpener: false,
      browserContextId: "pane",
    };
  }

  #outward(real: string): string | undefined {
    for (const [outward, inner] of this.#sessions) if (inner === real) return outward;
    return undefined;
  }

  #deliver(method: string, params: Record<string, unknown>, real: string): void {
    if (this.#closed || this.#control.held()) return;
    const page = this.#outward(real);
    const nested = page === undefined ? [...this.#nested].find(([, inner]) => inner === real)?.[0] : undefined;
    const sessionId = page ?? nested;
    if (sessionId === undefined) return;
    if (method === "Target.receivedMessageFromTarget") return;
    if (method === "Target.attachedToTarget" && typeof params["sessionId"] === "string") {
      const outward = opaqueId();
      this.#nested.set(outward, params["sessionId"]);
      this.#parents.set(outward, sessionId);
      this.#emit({ method, params: { ...params, sessionId: outward }, sessionId });
      return;
    }
    if (method === "Target.detachedFromTarget" && typeof params["sessionId"] === "string") {
      const inner = params["sessionId"];
      const outward = [...this.#nested].find(([, each]) => each === inner)?.[0];
      if (outward === undefined) return;
      this.#nested.delete(outward);
      this.#parents.delete(outward);
      this.#emit({ method, params: { ...params, sessionId: outward }, sessionId });
      return;
    }
    this.#emit({ method, params, sessionId });
  }

  async #attach(params: Record<string, unknown>): Promise<{ sessionId: string }> {
    if (params["targetId"] !== this.#targetId) throw new CdpError(-32602, "No target with given id found");
    if (params["flatten"] !== true) throw new CdpError(-32602, "Only flatten sessions are supported");
    if (this.#control.held()) throw personHolds();
    const epoch = this.#control.epoch();
    const own = await this.#guarded(this.#debugger.sendCommand("Target.getTargetInfo"), epoch);
    const info: unknown = typeof own === "object" && own !== null ? Reflect.get(own, "targetInfo") : undefined;
    const realTarget: unknown = typeof info === "object" && info !== null ? Reflect.get(info, "targetId") : undefined;
    if (typeof realTarget !== "string") throw new CdpError(-32000, "The pane did not report its page");
    if (this.#closed) throw new CdpError(-32000, "The connection closed");
    if (this.#control.held() || this.#control.epoch() !== epoch) throw personHolds();
    const attaching = this.#debugger.sendCommand("Target.attachToTarget", { targetId: realTarget, flatten: true });
    let attached: unknown;
    try {
      attached = await this.#guarded(attaching, epoch);
    } catch (error) {
      void attaching
        .then((late) => {
          const real: unknown = typeof late === "object" && late !== null ? Reflect.get(late, "sessionId") : undefined;
          if (typeof real === "string") return this.#debugger.sendCommand("Target.detachFromTarget", { sessionId: real });
          return undefined;
        })
        .catch(() => undefined);
      throw error;
    }
    const real: unknown =
      typeof attached === "object" && attached !== null ? Reflect.get(attached, "sessionId") : undefined;
    if (typeof real !== "string") throw new CdpError(-32000, "The pane refused a session");
    if (this.#closed) {
      await this.#debugger.sendCommand("Target.detachFromTarget", { sessionId: real }).catch(() => undefined);
      throw new CdpError(-32000, "The connection closed");
    }
    const sessionId = opaqueId();
    this.#sessions.set(sessionId, real);
    this.#emit({
      method: "Target.attachedToTarget",
      params: { sessionId, targetInfo: this.#info(), waitingForDebugger: false },
    });
    return { sessionId };
  }

  async #guarded<T>(work: Promise<T>, epoch: number): Promise<T> {
    let cut = (): void => undefined;
    const held = new Promise<never>((_resolve, reject) => {
      cut = () => reject(personHolds());
    });
    this.#cuts.add(cut);
    try {
      const result = await Promise.race([work, held]);
      if (this.#control.epoch() !== epoch) throw personHolds();
      return result;
    } catch (error) {
      if (this.#control.epoch() !== epoch) throw personHolds();
      throw error;
    } finally {
      this.#cuts.delete(cut);
    }
  }

  async #detach(sessionId: string): Promise<void> {
    const real = this.#sessions.get(sessionId);
    if (real === undefined) throw new CdpError(-32602, "No session with given id");
    this.#sessions.delete(sessionId);
    await this.#debugger.sendCommand("Target.detachFromTarget", { sessionId: real }).catch(() => undefined);
    this.#emit({ method: "Target.detachedFromTarget", params: { sessionId, targetId: this.#targetId } });
  }

  async #emulate(method: string, params: Record<string, unknown>, session: string | undefined): Promise<unknown> {
    switch (method) {
      case "Browser.getVersion":
        return { protocolVersion: "1.3", product: "Peacock/BrowserPane", revision: "", userAgent: "", jsVersion: "" };
      case "Target.setDiscoverTargets":
        this.#discover = params["discover"] === true;
        if (this.#discover) this.#emit({ method: "Target.targetCreated", params: { targetInfo: this.#info() } });
        return {};
      case "Target.getTargets":
        return { targetInfos: [this.#info()] };
      case "Target.getTargetInfo":
        if (params["targetId"] === undefined) {
          return { targetInfo: { targetId: "browser", type: "browser", title: "", url: "", attached: true } };
        }
        if (params["targetId"] !== this.#targetId) throw new CdpError(-32602, "No target with given id found");
        return { targetInfo: this.#info() };
      case "Target.attachToTarget":
        return await this.#attach(params);
      case "Target.detachFromTarget":
        await this.#detach(String(params["sessionId"] ?? ""));
        return {};
      case "Target.activateTarget":
        if (params["targetId"] !== this.#targetId) throw new CdpError(-32602, "No target with given id found");
        return {};
      case "Target.setAutoAttach":
        return {};
      case "Target.closeTarget":
      case "Page.close": {
        const own = session ?? [...this.#sessions.keys()][0];
        if (method === "Target.closeTarget" && params["targetId"] !== this.#targetId) {
          throw new CdpError(-32602, "No target with given id found");
        }
        if (own !== undefined && this.#sessions.has(own)) await this.#detach(own);
        return method === "Target.closeTarget" ? { success: true } : {};
      }
      case "Target.createTarget":
        throw new CdpError(-32000, "A browser pane has one page: navigate it instead");
      default:
        throw notFound(method);
    }
  }

  async handle(message: unknown): Promise<Record<string, unknown>> {
    const raw = typeof message === "object" && message !== null ? message : {};
    const id: unknown = Reflect.get(raw, "id");
    const method: unknown = Reflect.get(raw, "method");
    const given: unknown = Reflect.get(raw, "params");
    const session: unknown = Reflect.get(raw, "sessionId");
    const sessionId = typeof session === "string" ? session : undefined;
    const reply = (body: Record<string, unknown>) => ({
      id,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...body,
    });
    try {
      if (typeof id !== "number" || typeof method !== "string") throw new CdpError(-32600, "Invalid request");
      const params = typeof given === "object" && given !== null ? (given as Record<string, unknown>) : {};
      if (method.startsWith("Peacock.")) {
        const route = routeOf(method, params, false);
        if (route instanceof CdpError) throw route;
        return reply({ result: await this.#control.peacock(method, params) });
      }
      if (this.#control.held() && sessionId !== undefined) throw personHolds();
      const real = sessionId === undefined ? undefined : (this.#sessions.get(sessionId) ?? this.#nested.get(sessionId));
      if (sessionId !== undefined && real === undefined) {
        throw new CdpError(-32001, "Session with given id not found.");
      }
      const route = routeOf(method, params, real !== undefined);
      if (route instanceof CdpError) throw route;
      if (route === "emulate") return reply({ result: await this.#emulate(method, params, sessionId) });
      const forwarded = method === "Target.setAutoAttach" ? { ...params, flatten: true } : params;
      const result = (await this.#guarded(this.#debugger.sendCommand(method, forwarded, real), this.#control.epoch())) ?? {};
      return reply({ result });
    } catch (error) {
      const code = error instanceof CdpError ? error.code : -32000;
      return reply({ error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  yieldToPerson(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    for (const cut of [...this.#cuts]) cut();
    this.#cuts.clear();
    const pages = [...this.#sessions];
    const nested = [...this.#nested.keys()];
    this.#sessions.clear();
    this.#nested.clear();
    for (const outward of nested) {
      const parent = this.#parents.get(outward);
      this.#emit({
        method: "Target.detachedFromTarget",
        params: { sessionId: outward },
        ...(parent === undefined ? {} : { sessionId: parent }),
      });
    }
    this.#parents.clear();
    for (const [outward] of pages) {
      this.#emit({ method: "Target.detachedFromTarget", params: { sessionId: outward, targetId: this.#targetId } });
    }
    return Promise.allSettled(
      pages.map(([, real]) => this.#debugger.sendCommand("Target.detachFromTarget", { sessionId: real })),
    ).then(() => undefined);
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.#closed) this.#emit({ method, params });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#debugger.off("message", this.#listener);
    for (const cut of [...this.#cuts]) cut();
    this.#cuts.clear();
    const reals = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#nested.clear();
    this.#parents.clear();
    await Promise.allSettled(
      reals.map((real) => this.#debugger.sendCommand("Target.detachFromTarget", { sessionId: real })),
    );
  }
}
