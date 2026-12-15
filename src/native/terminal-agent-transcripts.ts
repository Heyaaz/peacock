import type {
  AgentEvent,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
} from "../../shared/agent-contract";
import { selectTranscriptPage, transcriptSyncWindow } from "../../shared/transcript-page";
import { transcriptDelivery, transcriptItemEqual } from "../../shared/transcript-item-equal";
import type { TranscriptParser } from "../../shared/omp-rpc/transcript-records";
import { createClaudeTranscriptParser } from "../../electron/herdr-core/transcript/claude-transcript";
import { createOmpTranscriptParser } from "../../electron/herdr-core/transcript/omp-transcript";
import type { ApprovalOverlay } from "./terminal-agent-approvals";

export type TranscriptFormat = "claude" | "omp";

export type TranscriptLocation =
  | { format: TranscriptFormat; path: string }
  | { format: "claude"; claudeCwd: string; claudeSession: string };

export interface TranscriptChunk {
  path: string;
  size: number;
  identity: string;
  text: string;
  consumed: number;
  read: number;
}

export type TranscriptReader = (
  location: TranscriptLocation,
  offset: number,
  limit: number,
) => Promise<TranscriptChunk | undefined>;

export const INITIAL_READ_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
export const TRANSCRIPT_POLL_MS = 250;
const APPEND_EVENT_LIMIT = 16;

const PARSERS: Record<TranscriptFormat, (sessionId: string) => TranscriptParser> = {
  claude: createClaudeTranscriptParser,
  omp: createOmpTranscriptParser,
};

function locationKey(location: TranscriptLocation | undefined): string | undefined {
  if (!location) return undefined;
  if ("path" in location) return `${location.format}:${location.path}`;
  return `claude:${location.claudeCwd}\u0000${location.claudeSession}`;
}

export class TranscriptFollower {
  private parser: TranscriptParser;
  private location: TranscriptLocation | undefined;
  private identity: string | undefined;
  private offset = 0;
  private torn = false;
  readonly sessionId: string;
  private readonly reader: TranscriptReader;
  private readonly initialBytes: number;

  constructor(sessionId: string, reader: TranscriptReader, initialBytes = INITIAL_READ_BYTES) {
    this.sessionId = sessionId;
    this.reader = reader;
    this.initialBytes = initialBytes;
    this.parser = PARSERS.claude(sessionId);
  }

  async sync(location: TranscriptLocation | undefined): Promise<boolean> {
    const moved = locationKey(location) !== locationKey(this.location);
    if (!location) {
      if (!moved) return false;
      this.reset(undefined);
      return true;
    }
    const info = await this.reader(location, 0, 0);
    if (!info) {
      if (!moved && this.identity === undefined) return false;
      this.reset(location);
      return true;
    }
    let changed = false;
    if (moved || info.identity !== this.identity || info.size < this.offset) {
      this.reset(location);
      this.identity = info.identity;
      this.offset = Math.max(0, info.size - this.initialBytes);
      this.torn = this.offset > 0;
      changed = true;
    }
    if (info.size > this.offset) changed = (await this.read(location, info.size)) || changed;
    return changed;
  }

  items(): TranscriptItem[] {
    return this.parser.items();
  }

  revision(): string | undefined {
    return this.identity === undefined
      ? undefined
      : `${locationKey(this.location) ?? ""}:${this.identity}:${this.offset}`;
  }

  private reset(location: TranscriptLocation | undefined): void {
    this.location = location;
    this.identity = undefined;
    this.offset = 0;
    this.torn = false;
    this.parser = PARSERS[location?.format ?? "claude"](this.sessionId);
  }

  private async read(location: TranscriptLocation, size: number): Promise<boolean> {
    let consumed = false;
    while (this.offset < size) {
      const length = Math.min(READ_CHUNK_BYTES, size - this.offset);
      const chunk = await this.reader(location, this.offset, length);
      if (!chunk || chunk.read <= 0 || chunk.identity !== this.identity) break;
      if (chunk.consumed <= 0) {
        if (chunk.read < READ_CHUNK_BYTES) break;
        this.offset += chunk.read;
        this.torn = true;
        continue;
      }
      let text = chunk.text;
      this.offset += chunk.consumed;
      if (this.torn) {
        text = text.slice(text.indexOf("\n") + 1);
        this.torn = false;
      }
      if (text) {
        this.parser.write(text);
        consumed = true;
      }
    }
    return consumed;
  }
}

export interface TerminalTranscriptsOptions {
  locate(sessionId: string): Promise<TranscriptLocation | undefined>;
  read: TranscriptReader;
  emit(event: AgentEvent): void;
  overlay?(sessionId: string): ApprovalOverlay[];
  onRows?(sessionId: string, rows: readonly TranscriptItem[]): void;
  pollMs?: number;
  initialBytes?: number;
  log?(message: string, error?: unknown): void;
}

export class TerminalTranscripts {
  private readonly followers = new Map<string, TranscriptFollower>();
  private watched = new Set<string>();
  private readonly published = new Map<string, TranscriptItem[]>();
  private readonly baselines = new Map<string, TranscriptItem[]>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private readonly syncing = new Map<string, Promise<{ follower: TranscriptFollower; changed: boolean }>>();
  private readonly composed = new Map<string, { version: number; items: TranscriptItem[] }>();
  private readonly overlayVersions = new Map<string, number>();
  private readonly options: TerminalTranscriptsOptions;

  constructor(options: TerminalTranscriptsOptions) {
    this.options = options;
  }

  watch(sessionIds: readonly string[]): void {
    this.watched = new Set(sessionIds);
    for (const sessionId of this.followers.keys())
      if (!this.watched.has(sessionId) && !this.published.has(sessionId)) this.followers.delete(sessionId);
    if (this.watched.size > 0 && !this.timer) {
      this.timer = setInterval(() => void this.tick(), this.options.pollMs ?? TRANSCRIPT_POLL_MS);
    } else if (this.watched.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async items(sessionId: string): Promise<TranscriptItem[]> {
    await this.synced(sessionId);
    return this.composed.get(sessionId)?.items ?? [];
  }

  lastRowId(sessionId: string): string | undefined {
    return this.composed.get(sessionId)?.items.at(-1)?.id;
  }

  refresh(sessionId: string): void {
    this.overlayVersions.set(sessionId, (this.overlayVersions.get(sessionId) ?? 0) + 1);
    void this.synced(sessionId)
      .then(() => {
        if (this.composed.get(sessionId)?.version !== this.overlayVersions.get(sessionId))
          return this.synced(sessionId);
        return undefined;
      })
      .catch((error: unknown) => this.options.log?.(`could not read the transcript of ${sessionId}`, error));
  }

  async page(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    const items = await this.items(sessionId);
    this.published.set(sessionId, items);
    return selectTranscriptPage(items, request);
  }

  async changes(sessionId: string): Promise<TranscriptChange> {
    const items = await this.items(sessionId);
    const previous = this.baselines.get(sessionId);
    const next = transcriptSyncWindow(items, previous);
    this.baselines.set(sessionId, next);
    this.published.set(sessionId, items);
    return transcriptDelivery(previous, next);
  }

  async revision(sessionId: string): Promise<string | undefined> {
    const file = (await this.synced(sessionId)).follower.revision();
    const cards = this.overlayVersions.get(sessionId);
    return file === undefined && cards === undefined ? undefined : `${file ?? "none"}#${cards ?? 0}`;
  }

  forget(sessionId: string): void {
    this.composed.delete(sessionId);
    this.overlayVersions.delete(sessionId);
    this.followers.delete(sessionId);
    this.published.delete(sessionId);
    this.baselines.delete(sessionId);
    this.watched.delete(sessionId);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.followers.clear();
    this.published.clear();
    this.baselines.clear();
  }

  private synced(sessionId: string): Promise<{ follower: TranscriptFollower; changed: boolean }> {
    const running = this.syncing.get(sessionId);
    if (running) return running;
    const read = (async () => {
      let follower = this.followers.get(sessionId);
      if (!follower) {
        follower = new TranscriptFollower(sessionId, this.options.read, this.options.initialBytes);
        this.followers.set(sessionId, follower);
      }
      const read = await follower.sync(await this.options.locate(sessionId));
      if (read) this.options.onRows?.(sessionId, follower.items());
      const version = this.overlayVersions.get(sessionId) ?? 0;
      const held = this.composed.get(sessionId);
      const changed = read || held?.version !== version;
      if (changed) {
        const items = composeRows(follower.items(), this.options.overlay?.(sessionId) ?? []);
        this.composed.set(sessionId, { version, items });
        this.publish(sessionId, items);
      }
      return { follower, changed };
    })().finally(() => this.syncing.delete(sessionId));
    this.syncing.set(sessionId, read);
    return read;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const sessionId of [...this.watched]) {
        try {
          await this.synced(sessionId);
        } catch (error) {
          this.options.log?.(`could not read the transcript of ${sessionId}`, error);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private publish(sessionId: string, items: TranscriptItem[]): void {
    const previous = this.published.get(sessionId);
    if (!previous) return;
    this.published.set(sessionId, items);
    if (previous.length > items.length || previous.some((item, index) => items[index]?.id !== item.id)) {
      this.baselines.delete(sessionId);
      this.options.emit({ type: "transcript.invalidated", sessionId });
      return;
    }
    const changed: number[] = [];
    for (let index = 0; index < previous.length; index += 1)
      if (!transcriptItemEqual(previous[index]!, items[index]!)) changed.push(index);
    for (let index = previous.length; index < items.length; index += 1) changed.push(index);
    if (changed.length === 0) return;
    if (changed.length <= APPEND_EVENT_LIMIT) {
      for (const index of changed) this.options.emit({ type: "transcript.appended", item: items[index]! });
      return;
    }
    const from = Math.max(0, Math.min(changed[0]!, previous.length - 1));
    this.options.emit({ type: "transcript.synced", sessionId, items: items.slice(from) });
  }
}

const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "denied", "cancelled"]);

export function composeRows(items: readonly TranscriptItem[], overlays: readonly ApprovalOverlay[]): TranscriptItem[] {
  if (overlays.length === 0) return items.slice();
  const byId = new Map(overlays.map((overlay) => [overlay.row.id, overlay]));
  const rows = items.map((item) => {
    const overlay = byId.get(item.id);
    if (!overlay) return item;
    byId.delete(item.id);
    if (item.kind !== "tool" || overlay.released || FINAL_STATUSES.has(item.status)) return item;
    const { permissionOptions: _options, ...base } = item;
    return {
      ...base,
      status: overlay.row.status,
      ...(overlay.row.permissionOptions ? { permissionOptions: overlay.row.permissionOptions } : {}),
      ...(overlay.row.autoDecision ? { autoDecision: overlay.row.autoDecision } : {}),
    };
  });
  const placedAfter = new Map<string, string | undefined>();
  for (const overlay of overlays) {
    if (!byId.has(overlay.row.id)) continue;
    const anchor = overlay.afterId === undefined ? -1 : rows.findIndex((row) => row.id === overlay.afterId);
    if (anchor < 0) rows.push(overlay.row);
    else {
      let at = anchor + 1;
      while (at < rows.length && placedAfter.has(rows[at]!.id) && placedAfter.get(rows[at]!.id) === overlay.afterId)
        at += 1;
      rows.splice(at, 0, overlay.row);
    }
    placedAfter.set(overlay.row.id, overlay.afterId);
  }
  return rows;
}
