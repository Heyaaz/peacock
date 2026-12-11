/**
 * Doriterm-compatible E2EE Mesh, Remote Machines, Remote Files, and Embedded Browser Pane IPC.
 *
 * All cryptographic handshakes (Noise IK / IKpsk2 / CPace) and relay WebSockets run strictly
 * inside the Electron main process so the renderer keeps its hardened CSP.
 */

export const MESH_IPC = {
  getState: "agent-control:mesh:get-state",
  pairByLink: "agent-control:mesh:pair-by-link",
  lookupCode: "agent-control:mesh:lookup-code",
  pairByCode: "agent-control:mesh:pair-by-code",
  connectMachine: "agent-control:mesh:connect-machine",
  disconnectMachine: "agent-control:mesh:disconnect-machine",
  renameMachine: "agent-control:mesh:rename-machine",
  removeMachine: "agent-control:mesh:remove-machine",
  listTerminals: "agent-control:mesh:list-terminals",
  openRemoteTerminal: "agent-control:mesh:open-remote-terminal",
  listFiles: "agent-control:mesh:list-files",
  readFile: "agent-control:mesh:read-file",
  setHostUplink: "agent-control:mesh:set-host-uplink",
  issueHostPairing: "agent-control:mesh:issue-host-pairing",
  clearHostPairing: "agent-control:mesh:clear-host-pairing",
  revokePairedDevice: "agent-control:mesh:revoke-paired-device",
  dismissRelayNotice: "agent-control:mesh:dismiss-relay-notice",
  foundMesh: "agent-control:mesh:found-mesh",
  revokeMeshMember: "agent-control:mesh:revoke-mesh-member",
  renameMeshMember: "agent-control:mesh:rename-mesh-member",
  leaveMesh: "agent-control:mesh:leave-mesh",
  exportMeshRecords: "agent-control:mesh:export-mesh-records",
  mergeMeshRecords: "agent-control:mesh:merge-mesh-records",
  resolveBrowserUrl: "agent-control:mesh:resolve-browser-url",
} as const;

export const BROWSER_PANE_IPC = {
  show: "agent-control:browser-pane:show",
  hide: "agent-control:browser-pane:hide",
  close: "agent-control:browser-pane:close",
  command: "agent-control:browser-pane:command",
  grant: "agent-control:browser-pane:grant",
  issueGrant: "agent-control:browser-pane:issue-grant",
  revoke: "agent-control:browser-pane:revoke",
  snapshot: "agent-control:browser-pane:snapshot",
  state: "agent-control:browser-pane:state",
  takeControl: "agent-control:browser-pane:take-control",
  declineHelp: "agent-control:browser-pane:decline-help",
  handBack: "agent-control:browser-pane:hand-back",
  agentControls: "agent-control:browser-pane:agent-controls",
} as const;

export type MachineConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export interface RemoteMachineSummary {
  id: string;
  hostId: string;
  name: string;
  fingerprint: string;
  relayUrl: string;
  status: MachineConnectionStatus;
  coreVersion?: string;
  coreName?: string;
  terminalCount?: number;
  lastConnectedAt?: string;
  lastError?: string;
  addedAt: string;
}

export interface RemoteTerminalSummary {
  address: string;
  title: string;
  cwd: string;
  state: string;
  argv: string[];
  exitCode?: number | null;
  labels: Record<string, string>;
}

export interface MeshPairingOfferView {
  hostId: string;
  fingerprint: string;
  code: string;
  deepLink: string;
  qrLink: string;
  qrDataUrl?: string;
  relayUrl: string;
  expiresAt: string;
}

export interface MeshPairedDeviceView {
  id: string;
  name: string;
  fingerprint: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export interface HostUplinkState {
  enabled: boolean;
  status: "stopped" | "connecting" | "connected" | "error";
  hostId: string;
  fingerprint: string;
  relayUrl: string;
  activeSessions: number;
  /**
   * The paired devices with a session open through the relay right now, by id. The only sure sign
   * that one is on: a device's `lastSeenAt` moves when a session starts and when it ends, not while it runs.
   */
  activeDeviceIds: string[];
  pairing?: MeshPairingOfferView;
  pairedDevices: MeshPairedDeviceView[];
  lastError?: string;
}

export interface MeshLedgerMember {
  signPub: string;
  hostId: string;
  name: string;
  fingerprint: string;
  admitter?: string;
  isSelf: boolean;
}

export interface MeshLedgerSummary {
  founded: boolean;
  meshId?: string;
  recordCount: number;
  members: MeshLedgerMember[];
  revoked: string[];
}

export interface MeshState {
  deviceName: string;
  /** Always "" for now: Peacock has no shared default relay, so every relay address is one the user entered (#293). */
  defaultRelayUrl: string;
  machines: RemoteMachineSummary[];
  hostUplink: HostUplinkState;
  ledger?: MeshLedgerSummary;
  /**
   * "legacy-default-off": an update switched the host uplink off because it was on with the old shared relay, which
   * Peacock no longer reaches (#293). The 기기 연결 page says so once, then calls `dismissRelayNotice`.
   */
  relayNotice?: "legacy-default-off";
}

export interface PairCodeLookupResult {
  hostId: string;
  fingerprint: string;
  relayUrl: string;
}

export interface OpenRemoteTerminalInput {
  machineId: string;
  terminalAddress?: string;
  title?: string;
  cwd?: string;
  argv?: string[];
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  size?: number;
  gitStatus?: string;
}

export interface RemoteFileListResult {
  directory: string;
  entries: RemoteFileEntry[];
  platform?: "win32" | "posix";
}

export interface RemoteFileContentResult {
  path: string;
  name: string;
  kind: "text" | "markdown" | "image" | "pdf" | "binary";
  mimeType?: string;
  size: number;
  text?: string;
  dataUrl?: string;
  truncated?: boolean;
}

export interface BrowserPaneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BrowserPaneCommand =
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" }
  | { kind: "hard-reload" }
  | { kind: "stop" }
  | { kind: "zoom"; factor: number }
  | { kind: "find"; text: string; forward?: boolean; next?: boolean }
  | { kind: "find-stop" }
  | { kind: "focus"; on: "page" | "app" };

/**
 * Who drives a granted pane (#242): the agent; nobody yet, the agent having asked for help; or the
 * person, who took the page. From the moment the agent asks, its page sessions are let go and its
 * commands are refused. An unanswered request times out; a page the person took goes back to the
 * agent only when they hand it back.
 */
export type BrowserPaneControl = "agent" | "help_requested" | "human_control";

/** What the agent says it needs a person for; anything else it sends is "other". */
export type BrowserHelpKind = "sign-in" | "captcha" | "verification" | "other";

/** How a request for help ended: handed back after the person drove, declined, or left unanswered. */
export type BrowserHelpOutcome = "handed-back" | "declined" | "expired";

/** The agent's open request for help, or the one that ended last, as the window shows it. */
export interface BrowserHelpRequestView {
  id: string;
  /** The agent's own words, one plain line, cut to a few hundred characters. */
  reason: string;
  kind: BrowserHelpKind;
  /** The page when the agent asked. */
  url: string;
  title: string;
  requestedAt: string;
  /** `human_control` once the person has taken the page for it. */
  state: "pending" | "human_control" | "ended";
  outcome?: BrowserHelpOutcome;
  endedAt?: string;
  /** Ended, and the person took the page again since: no longer worth a line in the bar. */
  superseded?: boolean;
}

export interface BrowserPaneAgentControl {
  active: true;
  driver: string;
  port: number;
  grantedAt: string;
  connectedClients: number;
  control: BrowserPaneControl;
  request?: BrowserHelpRequestView;
}

/** A granted pane's agent control, as a window that just loaded asks for it. */
export interface BrowserPaneAgentControlEntry {
  id: string;
  agentControl: BrowserPaneAgentControl;
}

export interface BrowserPaneIssuedGrant extends BrowserPaneAgentControl {
  secret: string;
  keyHash: string;
}

export interface BrowserPaneFoundState {
  active: number;
  total: number;
}

export interface BrowserPaneState {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  agentControl?: BrowserPaneAgentControl;
  found?: BrowserPaneFoundState;
}

export interface MeshDesktopBridge {
  getState(): Promise<MeshState>;
  pairByLink(input: { link: string; name?: string; relayUrl?: string; replace?: boolean }): Promise<MeshState>;
  lookupCode(input: { code: string; relayUrl?: string }): Promise<PairCodeLookupResult>;
  pairByCode(input: { code: string; fingerprint: string; name?: string; relayUrl?: string; replace?: boolean }): Promise<MeshState>;
  connectMachine(machineId: string): Promise<MeshState>;
  disconnectMachine(machineId: string): Promise<MeshState>;
  renameMachine(machineId: string, name: string): Promise<MeshState>;
  removeMachine(machineId: string): Promise<MeshState>;
  listTerminals(machineId: string): Promise<RemoteTerminalSummary[]>;
  openRemoteTerminal(input: OpenRemoteTerminalInput): Promise<{ sessionId: string; machineId: string }>;
  listFiles(input: { machineId?: string; directory?: string }): Promise<RemoteFileListResult>;
  readFile(input: { machineId?: string; filePath: string }): Promise<RemoteFileContentResult>;
  setHostUplink(input: { enabled: boolean; relayUrl?: string }): Promise<MeshState>;
  issueHostPairing(): Promise<MeshState>;
  clearHostPairing(): Promise<MeshState>;
  revokePairedDevice(deviceId: string): Promise<MeshState>;
  /** The page has shown `relayNotice`: it is not reported again. */
  dismissRelayNotice(): Promise<MeshState>;
  foundMesh(name?: string): Promise<MeshState>;
  revokeMeshMember(input: { signPub: string; reason: "revoke" | "compromised" | "leave" }): Promise<MeshState>;
  renameMeshMember(input: { signPub: string; name: string }): Promise<MeshState>;
  leaveMesh(): Promise<MeshState>;
  exportMeshRecords(): Promise<string>;
  mergeMeshRecords(recordsJson: string): Promise<{ added: number; state: MeshState }>;
  resolveBrowserUrl(input: { url: string; machineId?: string }): Promise<{ url: string; remoteLabel?: string }>;
}

export interface BrowserPaneDesktopBridge {
  show(id: string, url: string, bounds: BrowserPaneBounds): Promise<void>;
  hide(id: string): Promise<void>;
  close(id: string): Promise<void>;
  command(id: string, command: BrowserPaneCommand): Promise<void>;
  grant(id: string, keyHash: string, driver?: string): Promise<{ port: number }>;
  issueGrant(id: string, driver?: string): Promise<BrowserPaneIssuedGrant>;
  revoke(id: string): Promise<void>;
  snapshot(id: string): Promise<string | null>;
  /** The person takes the page, asked for or not: the agent is cut off until it is handed back. */
  takeControl(id: string): Promise<void>;
  /** Declines the agent's open request for help. */
  declineHelp(id: string): Promise<void>;
  /** Gives the page back to the agent, which may attach again. */
  handBack(id: string): Promise<void>;
  /** Every granted pane's agent control now, for a window that missed the states sent before it loaded. */
  agentControls(): Promise<BrowserPaneAgentControlEntry[]>;
  onState(listener: (state: BrowserPaneState) => void): () => void;
}
