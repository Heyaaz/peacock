/**
 * CLI for the tailnet relay (relay.ts). Built into one dependency-free file by `npm run relay:build`:
 *
 *   node tailnet-relay.mjs --host 100.109.60.67 --port 8787
 *
 * Options (each also read from the environment):
 *   --host <addr>      RELAY_HOST     address to bind (default 127.0.0.1)
 *   --port <n>         RELAY_PORT     port to bind (default 8787)
 *   --origin <url>     RELAY_ORIGINS  relay URL hosts dial, repeatable / comma-separated (default http://<host>:<port>)
 *
 * Peacock's relay setting then takes http://<host>:<port>. Logs go to stdout, one line per event.
 */
import { parseArgs } from "node:util";
import { RELAY_VERSION, startTailnetRelay } from "./relay.js";

const USAGE = [
  "usage: node tailnet-relay.mjs [--host <addr>] [--port <n>] [--origin <url> ...]",
  "",
  "  --host <addr>    address to bind (env RELAY_HOST, default 127.0.0.1)",
  "  --port <n>       port to bind (env RELAY_PORT, default 8787)",
  "  --origin <url>   relay URL hosts dial, e.g. http://100.109.60.67:8787; repeatable",
  "                   (env RELAY_ORIGINS, comma-separated; default http://<host>:<port>)",
].join("\n");

function fail(message: string): never {
  process.stderr.write(message + "\n\n" + USAGE + "\n");
  process.exit(2);
}

let values: { host?: string; port?: string; origin?: string[]; help?: boolean; version?: boolean };
try {
  ({ values } = parseArgs({
    options: {
      host: { type: "string" },
      port: { type: "string" },
      origin: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
    strict: true,
  }));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (values.help === true) {
  process.stdout.write(USAGE + "\n");
  process.exit(0);
}
if (values.version === true) {
  process.stdout.write(RELAY_VERSION + "\n");
  process.exit(0);
}

const env = process.env;
const host = values.host ?? env.RELAY_HOST ?? "127.0.0.1";
const portText = values.port ?? env.RELAY_PORT ?? "8787";
const port = Number(portText);
if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 0 || port > 65535) fail("bad port: " + portText);
const origins = values.origin ?? (env.RELAY_ORIGINS ?? "").split(",").filter((origin) => origin.trim() !== "");

const stamp = (event: string, detail = ""): void => {
  process.stdout.write(new Date().toISOString() + " " + event + (detail === "" ? "" : " " + detail) + "\n");
};

let relay: Awaited<ReturnType<typeof startTailnetRelay>>;
try {
  relay = await startTailnetRelay({ host, port, origins });
} catch (error) {
  stamp("start-failed", "error=" + JSON.stringify(error instanceof Error ? error.message : String(error)));
  process.exit(1);
}

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  stamp("shutdown", "signal=" + signal);
  const force = setTimeout(() => process.exit(0), 5_000);
  force.unref();
  void relay.close().finally(() => process.exit(0));
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
// A supervisor (launchd) restarts the relay; hosts redial and re-register their pairing slots on their own.
process.on("uncaughtException", (error) => {
  stamp("fatal", "error=" + JSON.stringify(error.stack ?? error.message));
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  stamp("fatal", "error=" + JSON.stringify(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)));
  process.exit(1);
});
