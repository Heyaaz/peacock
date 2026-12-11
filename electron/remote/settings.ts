import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REMOTE_DEFAULT_PORT, parseRemotePort } from "../../shared/remote-protocol.js";

/**
 * Remote access settings live in their own file rather than in the renderer's
 * preferences record: the desktop settings dialog round-trips the whole
 * preferences object, and a host-side security switch should not be something
 * that object can silently drop.
 */

export interface RemoteSettings {
  enabled: boolean;
  port: number;
  /**
   * The other computers (mesh machine IDs) whose shells a phone with terminal access may open. Empty is off,
   * and a file written before this field reads as empty: the switch starts off and stays off until turned on.
   */
  terminalMachines: string[];
}

const MACHINE_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_TERMINAL_MACHINES = 64;

/** A list as the switch may hold it: machine IDs only, each once. Anything else is dropped, not trusted. */
export function parseTerminalMachines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const machines = value.filter((item): item is string => typeof item === "string" && MACHINE_ID.test(item));
  return [...new Set(machines)].slice(0, MAX_TERMINAL_MACHINES);
}

export function isTerminalMachineId(value: unknown): value is string {
  return typeof value === "string" && MACHINE_ID.test(value);
}

export function parseRemoteSettings(value: unknown): RemoteSettings {
  const candidate = value && typeof value === "object" ? (value as Partial<RemoteSettings>) : {};
  return {
    enabled: candidate.enabled === true,
    port: parseRemotePort(candidate.port) ?? REMOTE_DEFAULT_PORT,
    terminalMachines: parseTerminalMachines(candidate.terminalMachines),
  };
}

export class RemoteSettingsStore {
  private readonly filePath: string;
  private settings: RemoteSettings;

  constructor(directory: string) {
    this.filePath = path.join(directory, "remote-access.json");
    this.settings = this.read();
  }

  get(): RemoteSettings {
    return { ...this.settings, terminalMachines: [...this.settings.terminalMachines] };
  }

  save(value: unknown): RemoteSettings {
    this.settings = parseRemoteSettings(value);
    this.persist();
    return this.get();
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(this.settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryPath, this.filePath);
  }

  private read(): RemoteSettings {
    try {
      return parseRemoteSettings(JSON.parse(readFileSync(this.filePath, "utf8")));
    } catch {
      return parseRemoteSettings(undefined);
    }
  }
}
