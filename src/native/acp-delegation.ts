export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export type AcpTurnOutcome =
  | "completed"
  | "cancelled"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "failed"
  | "exited";

export interface AcpTurnReport {
  sessionId: string;
  outcome: AcpTurnOutcome;
  answer: string;
  detail?: string;
  exitCode?: number | null;
}

export interface AcpDelegationPort {
  mcpServers(sessionId: string): Promise<AcpMcpServer[]>;
  turnStarted?(sessionId: string): void;
  turnEnded(report: AcpTurnReport): void;
}

let registered: AcpDelegationPort | undefined;

export function registerAcpDelegationPort(port: AcpDelegationPort): () => void {
  registered = port;
  return () => {
    if (registered === port) registered = undefined;
  };
}

export function registeredAcpDelegationPort(): AcpDelegationPort | undefined {
  return registered;
}
