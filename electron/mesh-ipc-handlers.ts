import { ipcMain } from "electron";
import {
  BROWSER_PANE_IPC,
  MESH_IPC,
  type BrowserPaneBounds,
  type BrowserPaneCommand,
  type MeshState,
  type OpenRemoteTerminalInput,
} from "../shared/mesh-ipc.js";
import type { IpcSecurity } from "./ipc-security.js";
import type { BrowserPaneViews } from "./mesh/browser-pane-views.js";
import type { PaneCdpGateway } from "./mesh/pane-cdp.js";
import type { PeacockHostUplink } from "./mesh/host-uplink.js";
import type { MeshLedgerService } from "./mesh/mesh-ledger.js";
import type { MeshStore } from "./mesh/mesh-store.js";
import type { RemoteMachineManager } from "./mesh/remote-machine-manager.js";
import type { RemotePortForwarder } from "./mesh/remote-port-forward.js";
import type { TerminalSessionStore } from "./terminal-session-store.js";

export interface MeshIpcDeps {
  store: MeshStore;
  machines: RemoteMachineManager;
  uplink: PeacockHostUplink;
  ledger: MeshLedgerService;
  portForwarder: RemotePortForwarder;
  terminalSessions: TerminalSessionStore;
  browserViews: BrowserPaneViews;
  browserCdp: PaneCdpGateway;
  onSessionsChanged?: () => void;
}

export function registerMeshIpcHandlers(
  ipcSecurity: IpcSecurity,
  deps: MeshIpcDeps,
): () => void {
  const buildState = (): MeshState => ({
    deviceName: deps.store.deviceName,
    // No shared default relay (#293): the window shows an empty field until the user enters their own.
    defaultRelayUrl: "",
    machines: deps.machines.listSummaries(),
    hostUplink: deps.uplink.state(),
    ledger: deps.ledger.summary(),
    ...(deps.store.legacyRelaySwitchedOff ? { relayNotice: "legacy-default-off" as const } : {}),
  });

  const channels: string[] = [];
  const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    channels.push(channel);
    // `guarded` hands the handler the IPC event first; these handlers take only
    // the renderer's payload, so the event stops at this wrapper.
    ipcMain.handle(channel, ipcSecurity.guarded((_event: unknown, ...args: unknown[]) => fn(...args)));
  };

  handle(MESH_IPC.getState, () => buildState());

  handle(MESH_IPC.pairByLink, async (raw: unknown) => {
    const input = asRecord(raw);
    const link = asString(input.link, "link");
    await deps.machines.pairByLink({
      link,
      name: optionalString(input.name),
      relayUrl: optionalString(input.relayUrl),
      replace: input.replace === true,
    });
    return buildState();
  });

  handle(MESH_IPC.lookupCode, async (raw: unknown) => {
    const input = asRecord(raw);
    const code = asString(input.code, "code");
    return deps.machines.lookupCode(code, optionalString(input.relayUrl));
  });

  handle(MESH_IPC.pairByCode, async (raw: unknown) => {
    const input = asRecord(raw);
    const code = asString(input.code, "code");
    const fingerprint = asString(input.fingerprint, "fingerprint");
    await deps.machines.pairByCode({
      code,
      fingerprint,
      name: optionalString(input.name),
      relayUrl: optionalString(input.relayUrl),
      replace: input.replace === true,
    });
    return buildState();
  });

  handle(MESH_IPC.connectMachine, async (raw: unknown) => {
    const machineId = asString(raw, "machineId");
    await deps.machines.connect(machineId);
    return buildState();
  });

  handle(MESH_IPC.disconnectMachine, (raw: unknown) => {
    const machineId = asString(raw, "machineId");
    deps.machines.disconnect(machineId);
    return buildState();
  });

  handle(MESH_IPC.renameMachine, (raw: unknown) => {
    const input = asRecord(raw);
    deps.machines.renameMachine(asString(input.machineId, "machineId"), asString(input.name, "name"));
    return buildState();
  });

  handle(MESH_IPC.removeMachine, (raw: unknown) => {
    const machineId = asString(raw, "machineId");
    deps.machines.removeMachine(machineId);
    return buildState();
  });

  handle(MESH_IPC.listTerminals, async (raw: unknown) => {
    const machineId = asString(raw, "machineId");
    return deps.machines.listTerminals(machineId);
  });

  handle(MESH_IPC.openRemoteTerminal, async (raw: unknown) => {
    const input = raw as OpenRemoteTerminalInput;
    const machineId = asString(input?.machineId, "machineId");
    const machine = deps.machines.getMachine(machineId);
    if (!machine) throw new Error("Remote machine not found");

    const hc = await deps.machines.connect(machineId);
    const coreId = deps.machines.coreInfo(machineId)?.core.id ?? machineId;
    const terminalAddress = optionalString(input.terminalAddress);

    if (terminalAddress) {
      const existing = deps.terminalSessions
        .list()
        .find((s) => s.machineId === machineId && s.terminalAddress === terminalAddress);
      if (existing) {
        return { sessionId: existing.id, machineId };
      }
      // Look up remote terminal metadata if available
      const listed = await hc.call("terminal.list", {}).catch(() => ({ terminals: [] }));
      const remoteTerm = listed.terminals.find((t) => t.address === terminalAddress);
      const record = deps.terminalSessions.create({
        title: input.title?.trim() || `${machine.name} · ${remoteTerm?.title || remoteTerm?.name || terminalAddress}`,
        workspace: input.cwd?.trim() || remoteTerm?.cwd || "~",
        agentKind: "shell",
        machineId,
        machineName: machine.name,
        coreId,
        terminalAddress,
      });
      deps.onSessionsChanged?.();
      return { sessionId: record.id, machineId };
    }

    const record = deps.terminalSessions.create({
      title: input.title?.trim() || `${machine.name} · Terminal`,
      workspace: input.cwd?.trim() || "~",
      agentKind: "shell",
      machineId,
      machineName: machine.name,
      ...(Array.isArray(input.argv) && input.argv.length > 0 ? { remoteArgv: input.argv } : {}),
    });
    deps.onSessionsChanged?.();
    return { sessionId: record.id, machineId };
  });

  handle(MESH_IPC.listFiles, async (raw: unknown) => {
    const input = asRecord(raw);
    return deps.machines.listFiles(optionalString(input.machineId), optionalString(input.directory));
  });

  handle(MESH_IPC.readFile, async (raw: unknown) => {
    const input = asRecord(raw);
    return deps.machines.readFile(optionalString(input.machineId), asString(input.filePath, "filePath"));
  });

  handle(MESH_IPC.setHostUplink, (raw: unknown) => {
    const input = asRecord(raw);
    deps.uplink.setConfig(input.enabled === true, optionalString(input.relayUrl));
    return buildState();
  });

  handle(MESH_IPC.issueHostPairing, async () => {
    await deps.uplink.issuePairing();
    return buildState();
  });

  handle(MESH_IPC.clearHostPairing, async () => {
    await deps.uplink.clearPairing();
    return buildState();
  });

  handle(MESH_IPC.revokePairedDevice, (raw: unknown) => {
    const deviceId = asString(raw, "deviceId");
    deps.uplink.revokeDevice(deviceId);
    return buildState();
  });

  handle(MESH_IPC.dismissRelayNotice, () => {
    deps.store.dismissLegacyRelayNotice();
    return buildState();
  });

  handle(MESH_IPC.foundMesh, (raw: unknown) => {
    deps.ledger.foundMesh(optionalString(raw));
    return buildState();
  });

  handle(MESH_IPC.revokeMeshMember, (raw: unknown) => {
    const input = asRecord(raw);
    const signPub = asString(input.signPub, "signPub");
    const reason =
      input.reason === "compromised" || input.reason === "leave" ? input.reason : "revoke";
    deps.ledger.revokeMember(signPub, reason);
    return buildState();
  });

  handle(MESH_IPC.renameMeshMember, (raw: unknown) => {
    const input = asRecord(raw);
    deps.ledger.renameMember(asString(input.signPub, "signPub"), asString(input.name, "name"));
    return buildState();
  });

  handle(MESH_IPC.leaveMesh, () => {
    deps.ledger.leaveMesh();
    return buildState();
  });

  handle(MESH_IPC.exportMeshRecords, () => JSON.stringify(deps.ledger.allRecords, null, 2));

  handle(MESH_IPC.mergeMeshRecords, (raw: unknown) => {
    const json = asString(raw, "recordsJson");
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Expected a JSON array of signed mesh records");
    const { added } = deps.ledger.mergeRecords(parsed);
    return { added, state: buildState() };
  });

  handle(MESH_IPC.resolveBrowserUrl, async (raw: unknown) => {
    const input = asRecord(raw);
    return deps.portForwarder.resolveUrlForMachine(
      asString(input.url, "url"),
      optionalString(input.machineId),
    );
  });

  // Embedded browser pane IPC (WebContentsView managed by main process)
  handle(BROWSER_PANE_IPC.show, (raw: unknown) => {
    const input = asRecord(raw);
    const id = asString(input.id, "id");
    const url = asString(input.url, "url");
    const bounds = input.bounds as BrowserPaneBounds;
    deps.browserViews.show(id, url, bounds);
  });

  handle(BROWSER_PANE_IPC.hide, (raw: unknown) => {
    deps.browserViews.hide(asString(raw, "id"));
  });

  handle(BROWSER_PANE_IPC.close, (raw: unknown) => {
    deps.browserViews.close(asString(raw, "id"));
  });

  handle(BROWSER_PANE_IPC.command, (raw: unknown) => {
    const input = asRecord(raw);
    deps.browserViews.command(asString(input.id, "id"), input.command as BrowserPaneCommand);
  });

  handle(BROWSER_PANE_IPC.grant, async (raw: unknown) => {
    const input = asRecord(raw);
    return deps.browserCdp.grant(
      asString(input.id, "id"),
      asString(input.keyHash, "keyHash"),
      optionalString(input.driver),
    );
  });

  handle(BROWSER_PANE_IPC.issueGrant, async (raw: unknown) => {
    const input = asRecord(raw);
    return deps.browserCdp.issueGrant(asString(input.id, "id"), optionalString(input.driver));
  });

  handle(BROWSER_PANE_IPC.revoke, (raw: unknown) => {
    deps.browserCdp.revoke(asString(raw, "id"));
  });

  handle(BROWSER_PANE_IPC.snapshot, async (raw: unknown) => {
    return deps.browserViews.snapshot(asString(raw, "id"));
  });

  // Handing the page to the person and back (#242). A pane without a grant, or a step that does not
  // apply any more (the agent's request already timed out), changes nothing.
  handle(BROWSER_PANE_IPC.takeControl, (raw: unknown) => {
    deps.browserCdp.takeControl(asString(raw, "id"));
  });

  handle(BROWSER_PANE_IPC.declineHelp, (raw: unknown) => {
    deps.browserCdp.declineHelp(asString(raw, "id"));
  });

  handle(BROWSER_PANE_IPC.handBack, (raw: unknown) => {
    deps.browserCdp.handBack(asString(raw, "id"));
  });

  // A window that loaded (or reloaded) after the states went out asks where each grant stands.
  handle(BROWSER_PANE_IPC.agentControls, () => deps.browserCdp.agentControls());

  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing ${field}`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
