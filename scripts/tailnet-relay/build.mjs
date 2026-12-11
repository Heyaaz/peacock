// Bundles the tailnet relay into one dependency-free file: scripts/tailnet-relay/dist/tailnet-relay.mjs.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const outfile = here("./dist/tailnet-relay.mjs");

await build({
  entryPoints: [here("./main.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // ws is CommonJS and require()s node builtins: give the ESM bundle a real require.
  banner: {
    js: "import { createRequire as __relayCreateRequire } from 'node:module';\nconst require = __relayCreateRequire(import.meta.url);",
  },
  // ws's optional native speedups; it falls back to plain JS when they are missing.
  external: ["bufferutil", "utf-8-validate"],
  legalComments: "eof",
  logLevel: "info",
});
console.log("built " + outfile);
