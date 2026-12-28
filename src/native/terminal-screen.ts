import { GhosttyCore, loadGhosttyWasm, type GhosttyWasm } from "@wterm/ghostty";

const GHOSTTY_WASM_URL = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

let loading: Promise<GhosttyWasm> | undefined;

function ghostty(wasmPath: string): Promise<GhosttyWasm> {
  loading ??= loadGhosttyWasm(wasmPath).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export async function renderScreenLines(
  data: string,
  cols: number,
  rows: number,
  wasmPath: string = GHOSTTY_WASM_URL,
): Promise<string[]> {
  const core = GhosttyCore.fromWasm(await ghostty(wasmPath));
  try {
    core.init(cols, rows);
    core.writeString(data);
    return Array.from({ length: core.getRows() }, (_, row) => {
      let line = "";
      for (let col = 0; col < core.getCols(); col += 1) {
        const cell = core.getCell(row, col);
        if (cell.width === 0) continue;
        line += cell.chars ?? (cell.char ? String.fromCodePoint(cell.char) : " ");
      }
      return line.trimEnd();
    });
  } finally {
    core.dispose();
  }
}
