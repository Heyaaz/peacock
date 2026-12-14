/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * packages/ghostty-wasm/src/engine-pool.ts
 */
import { GhosttyCore, type GhosttyOptions } from "@wterm/ghostty";

export const TERMINALS_PER_ENGINE = 8;

export type CoreOptions = Omit<GhosttyOptions, "wasmPath">;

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

export async function loadSharedGhosttyWasm(wasmPath: string): Promise<GhosttyWasmInstance> {
  const seed = await GhosttyCore.load({ wasmPath });
  const wasm = (seed as unknown as { wasm?: GhosttyWasmInstance }).wasm;
  if (wasm === undefined) {
    throw new Error("GhosttyCore did not expose its WASM instance for pooling");
  }
  return wasm;
}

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

export function acquireGhosttyCore(wasmPath: string, options: CoreOptions = {}): Promise<GhosttyCore> {
  let pool = poolsByWasmPath.get(wasmPath);
  if (!pool) {
    pool = new EnginePool(() => loadSharedGhosttyWasm(wasmPath));
    poolsByWasmPath.set(wasmPath, pool);
  }
  return pool.core(options);
}
