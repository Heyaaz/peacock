import { invoke } from "@tauri-apps/api/core";
import type {
  AcpFsProvider,
  AcpTerminalConnection,
  AcpTerminalOutput,
  AcpTerminalProvider,
} from "./tauri-acp-controller";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseExit(raw: unknown): { exitCode: number | null; signal: string | null } {
  const value = record(raw);
  return {
    exitCode: typeof value.exitCode === "number" && Number.isFinite(value.exitCode) ? value.exitCode : null,
    signal: typeof value.signal === "string" && value.signal ? value.signal : null,
  };
}

function parseOutput(raw: unknown): AcpTerminalOutput {
  const value = record(raw);
  const exit = value.exitStatus && typeof value.exitStatus === "object" ? parseExit(value.exitStatus) : undefined;
  return {
    output: typeof value.output === "string" ? value.output : "",
    truncated: value.truncated === true,
    ...(exit ? { exitStatus: exit } : {}),
  };
}

export const nativeAcpFsProvider: AcpFsProvider = {
  readTextFile: (path) => invoke<string>("native_acp_fs_read", { path }),
  writeTextFile: (path, content) => invoke<void>("native_acp_fs_write", { path, content }),
};

export const nativeAcpTerminalProvider: AcpTerminalProvider = {
  async create(request): Promise<AcpTerminalConnection> {
    const created = record(
      await invoke<unknown>("native_acp_terminal_create", { request }),
    );
    const id = typeof created.id === "string" ? created.id : "";
    if (!id) throw new Error("Terminal creation returned no id");
    return {
      output: async () => parseOutput(await invoke<unknown>("native_acp_terminal_output", { id })),
      waitForExit: async () => parseExit(await invoke<unknown>("native_acp_terminal_wait", { id })),
      kill: async () => {
        await invoke<void>("native_acp_terminal_kill", { id });
      },
      release: async () => {
        await invoke<void>("native_acp_terminal_release", { id });
      },
    };
  },
};
