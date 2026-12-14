import { execFile } from "node:child_process";
import type { TailscaleSummary } from "../../shared/remote-protocol.js";


export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type CommandRunner = (file: string, args: string[]) => Promise<CommandResult>;

export const SERVING_PORT = 443;

export const defaultCommandRunner: CommandRunner = (file, args) =>
  new Promise<CommandResult>((resolve) => {
    execFile(
      file,
      args,
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code as number)
            : error
              ? 1
              : 0;
        const failureText =
          (stderr ?? "").trim() ||
          (error instanceof Error ? error.message : "");
        resolve({ stdout: stdout ?? "", stderr: failureText, code });
      },
    );
  });

export interface ServeEntry {
  origin: string;
  path: string;
  proxy: string;
}

export function parseServeStatus(value: unknown): ServeEntry[] {
  if (!value || typeof value !== "object") return [];
  const web = (value as { Web?: unknown }).Web;
  if (!web || typeof web !== "object") return [];
  const entries: ServeEntry[] = [];
  for (const [origin, hostConfig] of Object.entries(web as Record<string, unknown>)) {
    const handlers =
      hostConfig && typeof hostConfig === "object"
        ? ((hostConfig as { Handlers?: unknown }).Handlers as Record<string, unknown> | undefined)
        : undefined;
    if (!handlers || typeof handlers !== "object") continue;
    for (const [path, handler] of Object.entries(handlers)) {
      const proxy =
        handler && typeof handler === "object" ? (handler as { Proxy?: unknown }).Proxy : undefined;
      entries.push({
        origin,
        path,
        proxy: typeof proxy === "string" ? proxy : "",
      });
    }
  }
  return entries;
}

export interface TailscaleStatusFields {
  backendState?: string;
  dnsName?: string;
  ipv4?: string;
  version?: string;
}

export function parseTailscaleStatus(value: unknown): TailscaleStatusFields {
  if (!value || typeof value !== "object") return {};
  const root = value as {
    BackendState?: unknown;
    Version?: unknown;
    Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
  };
  const addresses = Array.isArray(root.Self?.TailscaleIPs)
    ? root.Self?.TailscaleIPs.filter((entry): entry is string => typeof entry === "string")
    : [];
  const ipv4 = addresses.find((address) => /^\d+\.\d+\.\d+\.\d+$/u.test(address));
  const dnsName =
    typeof root.Self?.DNSName === "string" ? root.Self.DNSName.replace(/\.$/u, "") : undefined;
  return {
    ...(typeof root.BackendState === "string" ? { backendState: root.BackendState } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...(ipv4 ? { ipv4 } : {}),
    ...(typeof root.Version === "string" ? { version: root.Version } : {}),
  };
}

export function ownerLoginFromStatus(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const root = value as {
    BackendState?: unknown;
    Self?: { UserID?: unknown };
    User?: Record<string, unknown>;
  };
  if (root.BackendState !== "Running") return undefined;
  const userId = root.Self?.UserID;
  if (typeof userId !== "number" && typeof userId !== "string") return undefined;
  const user = root.User?.[String(userId)];
  if (!user || typeof user !== "object") return undefined;
  const login = (user as { LoginName?: unknown }).LoginName;
  return typeof login === "string" && login.trim() ? login.trim() : undefined;
}

export function serveTargetFor(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export function servingPort(entries: ServeEntry[], port: number): ServeEntry | undefined {
  const target = serveTargetFor(port);
  return entries.find((entry) => entry.proxy.replace(/\/$/u, "") === target);
}

export class TailscaleClient {
  private readonly runner: CommandRunner;
  private readonly binary: string;

  constructor(options: { runner?: CommandRunner; binary?: string } = {}) {
    this.runner = options.runner ?? defaultCommandRunner;
    this.binary = options.binary ?? "tailscale";
  }

  private async run(args: string[]): Promise<CommandResult> {
    return this.runner(this.binary, args);
  }

  private async runJson(args: string[]): Promise<unknown | undefined> {
    const result = await this.run(args);
    if (result.code !== 0) return undefined;
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      return undefined;
    }
  }

  async identity(): Promise<{ login: string } | undefined> {
    const login = ownerLoginFromStatus(await this.runJson(["status", "--json"]));
    return login ? { login } : undefined;
  }

  async summary(port: number): Promise<TailscaleSummary> {
    const version = await this.run(["version"]);
    if (version.code !== 0) {
      const missing = /ENOENT|not found|no such file/iu.test(version.stderr);
      return {
        installed: false,
        connected: false,
        serveEnabled: false,
        detail: missing
          ? "Tailscale이 설치되어 있지 않습니다."
          : version.stderr.trim() || "Tailscale 상태를 확인할 수 없습니다.",
      };
    }
    const versionText = version.stdout.split("\n")[0]?.trim();
    const status = parseTailscaleStatus(await this.runJson(["status", "--json"]));
    const connected = status.backendState === "Running";
    const serve = parseServeStatus(await this.runJson(["serve", "status", "--json"]));
    const mapping = servingPort(serve, port);
    return {
      installed: true,
      connected,
      ...(status.backendState ? { backendState: status.backendState } : {}),
      ...(status.dnsName ? { dnsName: status.dnsName } : {}),
      ...(status.ipv4 ? { ipv4: status.ipv4 } : {}),
      ...(versionText ? { version: versionText } : {}),
      serveEnabled: Boolean(mapping),
      ...(mapping ? { serveTarget: mapping.proxy, serveOrigin: `https://${mapping.origin.split(":")[0]}` } : {}),
      ...(connected
        ? {}
        : {
            detail: status.backendState
              ? `Tailscale이 연결되어 있지 않습니다 (${status.backendState}).`
              : "Tailscale 상태를 읽을 수 없습니다.",
          }),
    };
  }

  async enableServe(port: number): Promise<CommandResult> {
    return this.run([
      "serve",
      "--bg",
      `--https=${SERVING_PORT}`,
      serveTargetFor(port),
    ]);
  }

  async disableServe(port: number, entries: ServeEntry[]): Promise<CommandResult> {
    const ours = serveTargetFor(port);
    const foreign = entries.filter((entry) => entry.proxy.replace(/\/$/u, "") !== ours);
    if (foreign.length) {
      return {
        stdout: "",
        code: 1,
        stderr: "다른 Serve 설정이 함께 있어 자동으로 해제하지 않았습니다.",
      };
    }
    const removed = await this.run(["serve", `--https=${SERVING_PORT}`, "off"]);
    if (removed.code === 0) return removed;
    return this.run(["serve", "reset"]);
  }

  async serveEntries(): Promise<ServeEntry[]> {
    return parseServeStatus(await this.runJson(["serve", "status", "--json"]));
  }
}
