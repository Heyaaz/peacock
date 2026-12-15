import { GjcAgentBackend } from "../backend/gjc-agent-backend";
import type { BackendAction } from "../backend/backend-actions";
import type { GjcDesktopBridge } from "../../shared/agent-contract";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import type { SessionSearchHit } from "../../shared/session-search";
import type { TerminalDesktopBridge } from "../../shared/terminal-ipc";
import type { TauriGjcBridge } from "./tauri-gjc-bridge";

export interface TauriBackendSearch {
  searchTranscripts(query: string, limit?: number): Promise<GlobalSearchResult[]>;
  searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]>;
}

export class TauriAgentBackend extends GjcAgentBackend {
  readonly unsupportedActions = new Set<BackendAction>();
  private readonly search?: TauriBackendSearch;

  constructor(
    bridge: TauriGjcBridge,
    search?: TauriBackendSearch,
    terminal?: TerminalDesktopBridge,
  ) {
    super(bridge as unknown as GjcDesktopBridge, terminal);
    this.search = search;
  }

  searchTranscripts(query: string, limit?: number): Promise<GlobalSearchResult[]> {
    return this.search?.searchTranscripts(query, limit) ?? Promise.resolve([]);
  }

  searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]> {
    return this.search?.searchSessions(query, limit) ?? Promise.resolve([]);
  }
}
