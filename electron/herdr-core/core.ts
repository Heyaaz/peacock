import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HcConnection, HcError, type HcTransport, type HelloInfo } from "./connection.js";
import { contaminatedNames, parseEnvBlock, withoutInherited } from "./env.js";
import { compareVersions, parseHcVersion } from "./version.js";

export type HcMode = "packaged" | "development" | "smoke";

const SESSION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
const THROWAWAY_SESSION = /^(?:gajae-smoke|gs)-\d+$/u;
const SOCKET_PATH_LIMIT = 103;

export function sessionFitsSocket(session: string, home: string = homedir()): boolean {
  const holder = path.join(home, ".local", "state", "herdr-core", session, `${session}.holder.00000000.sock`);
  return Buffer.byteLength(holder) <= SOCKET_PATH_LIMIT;
}

export function hcSessionName(
  mode: HcMode,
  pid: number = process.pid,
  override?: string,
  home: string = homedir(),
): string {
  const named = override?.trim();
  if (named && SESSION_NAME.test(named) && named !== "default") return named;
  if (mode === "packaged") return "gajae";
  if (mode === "development") return "gajae-dev";
  const smoke = `gajae-smoke-${pid}`;
  return sessionFitsSocket(smoke, home) ? smoke : `gs-${pid}`;
}

export function hcFailureText(stderr: string): string {
  const text = stderr.trim();
  if (!text) return "";
  for (const line of text.split("\n").reverse()) {
    try {
      const parsed = JSON.parse(line) as { error?: { message?: unknown; hint?: unknown } };
      const message = typeof parsed.error?.message === "string" ? parsed.error.message : "";
      const hint = typeof parsed.error?.hint === "string" && parsed.error.hint ? ` (${parsed.error.hint})` : "";
      if (message) return `${message}${hint}`;
    } catch {
    }
  }
  return text.split("\n").slice(-3).join(" ").slice(0, 500);
}

type DiagnosedTransport = HcTransport & { stderr?: () => string };

export function coreSocketPath(
  session: string,
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const state = env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(state, "herdr-core", session, `${session}.sock`);
}

export function spawnHcConnect(binary: string, env: Record<string, string>): DiagnosedTransport {
  const [command, args] = withoutInherited(binary, ["connect"]);
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4096);
  });
  const exited = new Promise<unknown>((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  child.stdin.on("error", () => undefined);
  return {
    readable: child.stdout,
    write: (bytes) => {
      if (!child.stdin.destroyed) child.stdin.write(bytes);
    },
    exited,
    kill: () => {
      child.kill();
    },
    stderr: () => stderr,
  };
}

export type HcRunner = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => Promise<{ code: number | null; stdout: string }>;

const runHc: HcRunner = (binary, args, env) =>
  new Promise((resolve) => {
    const [command, wrapped] = withoutInherited(binary, args);
    execFile(command, wrapped, { env, timeout: 30_000 }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout) });
    });
  });

export interface HcCoreOptions {
  session: string;
  locate: () => Promise<{ binary: string; version: number[] | null }>;
  environment: () => Promise<Record<string, string>>;
  disposable?: boolean;
  connect?: (binary: string, env: Record<string, string>) => HcTransport;
  run?: HcRunner;
  log?: (message: string) => void;
}

export class HcCore {
  readonly session: string;
  private opening: Promise<HcConnection> | undefined;
  private connection_: HcConnection | undefined;
  private hello_: HelloInfo | undefined;
  private launched: { binary: string; env: Record<string, string> } | undefined;
  private readonly connect: (binary: string, env: Record<string, string>) => DiagnosedTransport;
  private lastTransport: DiagnosedTransport | undefined;
  private readonly run: HcRunner;
  private readonly log: (message: string) => void;

  constructor(private readonly options: HcCoreOptions) {
    this.session = options.session;
    this.connect = options.connect ?? spawnHcConnect;
    this.run = options.run ?? runHc;
    this.log = options.log ?? ((message) => console.log(`herdr-core: ${message}`));
  }

  get core(): HelloInfo | undefined {
    return this.hello_;
  }

  isRunning(): boolean {
    return existsSync(coreSocketPath(this.session));
  }

  connection(): Promise<HcConnection> {
    if (!this.opening)
      this.opening = this.open().catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }

  private async open(): Promise<HcConnection> {
    const { binary, version } = await this.options.locate();
    const env = await this.options.environment();
    this.launched = { binary, env };
    let hc = this.newConnection(binary, env);
    let hello: HelloInfo;
    try {
      hello = await hc.hello();
    } catch (error) {
      hc.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const why = hcFailureText(this.lastTransport?.stderr?.() ?? "");
      if (why && error instanceof HcError) throw new HcError(error.kind, `${error.message}: ${why}`);
      throw error;
    }
    const running = parseHcVersion(hello.version);
    if (running && version && compareVersions(running, version) < 0) {
      this.log(`core ${hello.version} is older than this app's hc; restarting it on the newer one`);
      ({ hc, hello } = await this.restartAndReconnect(hc, binary, env));
    }
    const dirty = await this.contamination(hc);
    if (dirty.length > 0) {
      this.log(`core environment has ${dirty.join(", ")}; restarting it with Gajae's environment`);
      ({ hc, hello } = await this.restartAndReconnect(hc, binary, env));
      const still = await this.contamination(hc);
      if (still.length > 0) this.log(`core environment still has ${still.join(", ")}`);
    }
    this.connection_ = hc;
    this.hello_ = hello;
    return hc;
  }

  private newConnection(binary: string, env: Record<string, string>): HcConnection {
    return new HcConnection(() => {
      const transport = this.connect(binary, env);
      this.lastTransport = transport;
      return transport;
    }, {
      onEnd: (kind, message) => {
        if (kind !== "closed") this.log(`connection ended (${kind}): ${message}`);
      },
    });
  }

  private async restartAndReconnect(
    previous: HcConnection,
    binary: string,
    env: Record<string, string>,
  ): Promise<{ hc: HcConnection; hello: HelloInfo }> {
    previous.close();
    const result = await this.run(binary, ["server", "restart", "--json"], env);
    if (result.code !== 0) throw new HcError("restart_failed", `hc server restart failed (${result.code ?? "timeout"})`);
    const hc = this.newConnection(binary, env);
    return { hc, hello: await hc.hello() };
  }

  private async contamination(hc: HcConnection): Promise<string[]> {
    try {
      const ran = await hc.call("machine.exec", { argv: ["/usr/bin/env", "-0"], timeout: 5 });
      if (ran.code !== 0 || ran.timed_out || ran.truncated) return [];
      return contaminatedNames(parseEnvBlock(Buffer.from(ran.stdout, "base64").toString("utf8")));
    } catch {
      return [];
    }
  }

  stopSync(): void {
    if (!this.launched) return;
    const [command, args] = withoutInherited(this.launched.binary, ["server", "stop", "--json"]);
    spawnSync(command, args, { env: this.launched.env, timeout: 10_000, stdio: "ignore" });
    if (THROWAWAY_SESSION.test(this.session))
      rmSync(path.dirname(coreSocketPath(this.session)), { recursive: true, force: true });
  }

  dispose(): void {
    this.connection_?.close();
    this.connection_ = undefined;
    this.opening = undefined;
    if (this.options.disposable) this.stopSync();
  }
}
