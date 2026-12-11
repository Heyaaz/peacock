/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * packages/ghostty-wasm/src/engine-pool.ts
 */
import { GhosttyCore, type GhosttyOptions } from "@wterm/ghostty";

/** Terminals per engine instance: a trap or the 4 GB memory32 cap in one instance reaches at most this many. */
export const TERMINALS_PER_ENGINE = 8;

export type CoreOptions = Omit<GhosttyOptions, "wasmPath">;

/** Opaque underlying WebAssembly binding object held by `@wterm/ghostty`'s `GhosttyCore`. */
export type GhosttyWasmInstance = unknown;

type GhosttyCoreConstructor = new (wasm: GhosttyWasmInstance, options: GhosttyOptions) => GhosttyCore;

export type CoreFactory = (wasm: GhosttyWasmInstance, options: CoreOptions) => GhosttyCore;

interface Engine {
  readonly wasm: Promise<GhosttyWasmInstance>;
  cores: number;
}

const defaultCreateCore: CoreFactory = (wasm, options) => {
  const Ctor = GhosttyCore as unknown as GhosttyCoreConstructor;
  return new Ctor(wasm, options);
};

/**
 * Loads one ghostty-vt WebAssembly instance without allocating any terminal state (`termPtr === 0`),
 * so up to {@link TERMINALS_PER_ENGINE} `GhosttyCore` instances can share the same WASM memory safely.
 */
export async function loadSharedGhosttyWasm(wasmPath: string): Promise<GhosttyWasmInstance> {
  const seed = await GhosttyCore.load({ wasmPath });
  const wasm = (seed as unknown as { wasm?: GhosttyWasmInstance }).wasm;
  if (wasm === undefined) {
    throw new Error("GhosttyCore did not expose its WASM instance for pooling");
  }
  return wasm;
}

/**
 * Engine instances shared by terminals, up to {@link TERMINALS_PER_ENGINE} per instance.
 * Each WebAssembly instance owns a linear memory reservation; pooling prevents exhausting
 * browser virtual memory reservations across many tabs or reloads, and drops each instance
 * once its last core disposes.
 */
export class EnginePool {
  readonly #load: () => Promise<GhosttyWasmInstance>;
  readonly #createCore: CoreFactory;
  readonly #size: number;
  readonly #engines = new Set<Engine>();

  constructor(
    load: () => Promise<GhosttyWasmInstance>,
    size = TERMINALS_PER_ENGINE,
    createCore: CoreFactory = defaultCreateCore,
  ) {
    this.#load = load;
    this.#size = size;
    this.#createCore = createCore;
  }

  get engines(): number {
    return this.#engines.size;
  }

  /** A core on an engine with room, or on a new one; its `dispose` gives its place back. */
  async core(options: CoreOptions = {}): Promise<GhosttyCore> {
    const engine = this.#withRoom();
    engine.cores += 1;
    let wasm: GhosttyWasmInstance;
    try {
      wasm = await engine.wasm;
    } catch (error) {
      this.#release(engine);
      throw error;
    }
    const core = this.#createCore(wasm, options);
    const dispose = core.dispose.bind(core);
    let released = false;
    core.dispose = () => {
      dispose();
      if (released) return;
      released = true;
      this.#release(engine);
    };
    return core;
  }

  #withRoom(): Engine {
    for (const engine of this.#engines) {
      if (engine.cores < this.#size) return engine;
    }
    const engine: Engine = { wasm: this.#load(), cores: 0 };
    this.#engines.add(engine);
    engine.wasm.catch(() => this.#engines.delete(engine));
    return engine;
  }

  #release(engine: Engine): void {
    engine.cores -= 1;
    if (engine.cores === 0) this.#engines.delete(engine);
  }
}

const poolsByWasmPath = new Map<string, EnginePool>();

/** Acquires a pooled `GhosttyCore` for `wasmPath`, sharing up to 8 terminals per WASM instance. */
export function acquireGhosttyCore(wasmPath: string, options: CoreOptions = {}): Promise<GhosttyCore> {
  let pool = poolsByWasmPath.get(wasmPath);
  if (!pool) {
    pool = new EnginePool(() => loadSharedGhosttyWasm(wasmPath));
    poolsByWasmPath.set(wasmPath, pool);
  }
  return pool.core(options);
}
