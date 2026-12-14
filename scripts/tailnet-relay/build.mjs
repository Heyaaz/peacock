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
  banner: {
    js: "import { createRequire as __relayCreateRequire } from 'node:module';\nconst require = __relayCreateRequire(import.meta.url);",
  },
  external: ["bufferutil", "utf-8-validate"],
  legalComments: "eof",
  logLevel: "info",
});
console.log("built " + outfile);
