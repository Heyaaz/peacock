import type {
  AgentEvent,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
} from "../../shared/agent-contract";
import { withTranscriptRevision } from "../../shared/agent-contract";
import { selectTranscriptPage, transcriptSyncWindow } from "../../shared/transcript-page";
import { transcriptDelivery, transcriptItemEqual } from "../../shared/transcript-item-equal";
import type { TranscriptParser } from "../../shared/omp-rpc/transcript-records";
import { createClaudeTranscriptParser } from "../../core/herdr-core/transcript/claude-transcript";
import { createCodexTranscriptParser } from "../../core/herdr-core/transcript/codex-transcript";
import { createOmpTranscriptParser } from "../../core/herdr-core/transcript/omp-transcript";
import type { ApprovalOverlay } from "./terminal-agent-approvals";

export type TranscriptFormat = "claude" | "omp" | "codex";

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
export const MAX_RETAINED_UNWATCHED_TRANSCRIPTS = 4;
const MAX_SYNC_CONCURRENCY = 4;
const MAX_IDLE_BACKOFF_EXP = 3;

const PARSERS: Record<TranscriptFormat, (sessionId: string) => TranscriptParser> = {
  claude: createClaudeTranscriptParser,
  omp: createOmpTranscriptParser,
  codex: createCodexTranscriptParser,
};

const CWD_FIELD = /"cwd":"((?:[^"\\]|\\.)*)"/u;

export function lastTranscriptCwd(text: string): string | undefined {
  let found: string | undefined;
  for (const line of text.split("\n")) {
    if (line.includes('"isSidechain":true')) continue;
    const match = CWD_FIELD.exec(line);
    if (!match) continue;
    try {
      const cwd = JSON.parse(`"${match[1]}"`) as unknown;
      if (typeof cwd === "string" && cwd) found = cwd;
    } catch {
      continue;
    }
  }
  return found;
}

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
  private latestCwd: string | undefined;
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

  cwd(): string | undefined {
    return this.latestCwd;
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
    this.latestCwd = undefined;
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
        if (location.format === "claude") this.latestCwd = lastTranscriptCwd(text) ?? this.latestCwd;
        consumed = true;
      }
    }
    return consumed;
  }
}

export interface NativeTranscriptSync {
  changed: boolean;
  missing?: boolean;
  revision?: string;
  delta?: boolean;
  items?: TranscriptItem[];
  upserts?: TranscriptItem[];
  removedIds?: string[];
  cwd?: string;
}

export type NativeTranscriptSyncer = (
  sessionId: string,
  location: TranscriptLocation,
  sinceRevision?: string,
) => Promise<NativeTranscriptSync | undefined>;

export interface TerminalTranscriptsOptions {
  locate(sessionId: string): Promise<TranscriptLocation | undefined>;
  read: TranscriptReader;
  syncNative?: NativeTranscriptSyncer;
  forgetNative?(sessionId: string): void;
  emit(event: AgentEvent): void;
  overlay?(sessionId: string): ApprovalOverlay[];
  ended?(sessionId: string): boolean;
  onRows?(sessionId: string, rows: readonly TranscriptItem[]): void;
  onDirectory?(sessionId: string, cwd: string): void;
  pollMs?: number;
  initialBytes?: number;
  maxRetainedUnwatched?: number;
  maxSyncConcurrency?: number;
  log?(message: string, error?: unknown): void;
}

interface NativeSessionCache {
  revision?: string;
  byId: Map<string, TranscriptItem>;
  indexById: Map<string, number>;
  items: TranscriptItem[];
}

interface PollSchedule {
  idleTicks: number;
  nextPollAt: number;
}

function buildNativeCache(items: TranscriptItem[], revision: string | undefined): NativeSessionCache {
  const byId = new Map<string, TranscriptItem>();
  const indexById = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    byId.set(item.id, item);
    indexById.set(item.id, index);
  }
  return { revision, byId, indexById, items };
}

function applyNativeDelta(
  previous: NativeSessionCache | undefined,
  upserts: readonly TranscriptItem[],
  removedIds: readonly string[],
  revision: string | undefined,
): { cache: NativeSessionCache; changedIndices: number[] | undefined } {
  const byId = previous ? new Map(previous.byId) : new Map<string, TranscriptItem>();
  let hadRemoval = false;
  for (const id of removedIds) {
    if (byId.delete(id)) hadRemoval = true;
  }
  if (!hadRemoval && previous) {
    const items = previous.items.slice();
    const indexById = new Map(previous.indexById);
    const changedSet = new Set<number>();
    for (const item of upserts) {
      byId.set(item.id, item);
      const existingIndex = indexById.get(item.id);
      if (existingIndex !== undefined) {
        items[existingIndex] = item;
        changedSet.add(existingIndex);
      } else {
        const nextIndex = items.length;
        indexById.set(item.id, nextIndex);
        items.push(item);
        changedSet.add(nextIndex);
      }
    }
    const changedIndices = [...changedSet].sort((left, right) => left - right);
    return { cache: { revision, byId, indexById, items }, changedIndices };
  }
  for (const item of upserts) byId.set(item.id, item);
  const items = [...byId.values()];
  return { cache: buildNativeCache(items, revision), changedIndices: undefined };
}

export class TerminalTranscripts {
  private readonly followers = new Map<string, TranscriptFollower>();
  private readonly nativeState = new Map<string, NativeSessionCache>();
  private watched = new Set<string>();
  private watchedKey = "";
  private readonly published = new Map<string, TranscriptItem[]>();
  private readonly baselines = new Map<string, TranscriptItem[]>();
  private readonly retainedOrder = new Set<string>();
  private readonly pollSchedules = new Map<string, PollSchedule>();
  private timer: number | NodeJS.Timeout | undefined;
  private ticking = false;
  private visibilityListening = false;
  private readonly syncing = new Map<string, Promise<{ changed: boolean }>>();
  private readonly composed = new Map<string, { version: number; ended: boolean; items: TranscriptItem[] }>();
  private readonly overlayVersions = new Map<string, number>();
  private readonly options: TerminalTranscriptsOptions;

  constructor(options: TerminalTranscriptsOptions) {
    this.options = options;
  }

  private readonly onVisibility = (): void => {
    if (this.watched.size === 0) return;
    if (this.hidden()) {
      this.clearTimer();
      return;
    }
    const now = Date.now();
    const delay = this.pollMs();
    for (const sessionId of this.watched) {
      this.pollSchedules.set(sessionId, { idleTicks: 0, nextPollAt: now + delay });
    }
    if (!this.ticking && !this.timer) this.schedule();
  };

  watch(sessionIds: readonly string[]): void {
    const ids = [...new Set(sessionIds)];
    const key = ids.join("\0");
    if (key !== this.watchedKey) {
      this.watchedKey = key;
      this.watched = new Set(ids);
      const now = Date.now();
      const delay = this.pollMs();
      for (const existing of [...this.pollSchedules.keys()]) {
        if (!this.watched.has(existing)) this.pollSchedules.delete(existing);
      }
      for (const sessionId of ids) {
        this.touchRetained(sessionId);
        if (!this.pollSchedules.has(sessionId)) {
          this.pollSchedules.set(sessionId, { idleTicks: 0, nextPollAt: now + delay });
        }
      }
      this.pruneUnwatched();
      this.clearTimer();
    }
    if (this.watched.size > 0) {
      this.listenVisibility();
      if (this.hidden()) this.clearTimer();
      else if (!this.timer && !this.ticking) this.schedule();
    } else {
      this.clearTimer();
      this.unlistenVisibility();
    }
  }

  async items(sessionId: string): Promise<TranscriptItem[]> {
    this.touchRetained(sessionId);
    await this.synced(sessionId);
    this.pruneUnwatched();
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
    await this.synced(sessionId);
    return this.revisionValue(sessionId);
  }

  private revisionValue(sessionId: string): string | undefined {
    const file = this.nativeState.has(sessionId)
      ? this.nativeState.get(sessionId)?.revision
      : this.followers.get(sessionId)?.revision();
    const cards = this.overlayVersions.get(sessionId);
    return file === undefined && cards === undefined ? undefined : `${file ?? "none"}#${cards ?? 0}`;
  }

  forget(sessionId: string): void {
    this.composed.delete(sessionId);
    this.overlayVersions.delete(sessionId);
    this.followers.delete(sessionId);
    this.nativeState.delete(sessionId);
    this.published.delete(sessionId);
    this.baselines.delete(sessionId);
    this.retainedOrder.delete(sessionId);
    this.pollSchedules.delete(sessionId);
    this.watched.delete(sessionId);
    this.options.forgetNative?.(sessionId);
    if (this.watched.size === 0) {
      this.watchedKey = "";
      this.clearTimer();
      this.unlistenVisibility();
    }
  }

  dispose(): void {
    this.clearTimer();
    this.unlistenVisibility();
    for (const sessionId of this.nativeState.keys()) this.options.forgetNative?.(sessionId);
    this.watched.clear();
    this.watchedKey = "";
    this.followers.clear();
    this.nativeState.clear();
    this.published.clear();
    this.baselines.clear();
    this.composed.clear();
    this.overlayVersions.clear();
    this.retainedOrder.clear();
    this.pollSchedules.clear();
  }

  private maxRetainedUnwatched(): number {
    return Math.max(0, this.options.maxRetainedUnwatched ?? MAX_RETAINED_UNWATCHED_TRANSCRIPTS);
  }

  private touchRetained(sessionId: string): void {
    this.retainedOrder.delete(sessionId);
    this.retainedOrder.add(sessionId);
  }

  private pruneUnwatched(): void {
    const limit = this.maxRetainedUnwatched();
    const unwatched: string[] = [];
    for (const sessionId of this.retainedOrder) {
      if (!this.watched.has(sessionId) && !this.syncing.has(sessionId)) unwatched.push(sessionId);
    }
    const excess = unwatched.length - limit;
    if (excess <= 0) return;
    for (let index = 0; index < excess; index += 1) {
      const sessionId = unwatched[index]!;
      this.followers.delete(sessionId);
      if (this.nativeState.delete(sessionId)) this.options.forgetNative?.(sessionId);
      this.composed.delete(sessionId);
      this.published.delete(sessionId);
      this.baselines.delete(sessionId);
      this.overlayVersions.delete(sessionId);
      this.retainedOrder.delete(sessionId);
    }
  }

  private pollMs(): number {
    return this.options.pollMs ?? TRANSCRIPT_POLL_MS;
  }

  private hidden(): boolean {
    return typeof document !== "undefined" && document.hidden;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.watched.size === 0 || this.hidden() || this.ticking) return;
    this.clearTimer();
    const now = Date.now();
    const fallbackDelay = this.pollMs();
    let earliest = Number.POSITIVE_INFINITY;
    for (const sessionId of this.watched) {
      let entry = this.pollSchedules.get(sessionId);
      if (!entry) {
        entry = { idleTicks: 0, nextPollAt: now + fallbackDelay };
        this.pollSchedules.set(sessionId, entry);
      }
      if (entry.nextPollAt < earliest) earliest = entry.nextPollAt;
    }
    const delay = Number.isFinite(earliest) ? Math.max(0, earliest - now) : fallbackDelay;
    const timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delay);
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    this.timer = timer;
  }

  private listenVisibility(): void {
    if (this.visibilityListening || typeof document === "undefined") return;
    document.addEventListener("visibilitychange", this.onVisibility);
    this.visibilityListening = true;
  }

  private unlistenVisibility(): void {
    if (!this.visibilityListening || typeof document === "undefined") return;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.visibilityListening = false;
  }

  private synced(sessionId: string): Promise<{ changed: boolean }> {
    const running = this.syncing.get(sessionId);
    if (running) return running;
    const read = (async () => {
      const location = await this.options.locate(sessionId);
      let readChanged = false;
      let rawItems: TranscriptItem[] | undefined;
      let deltaChangedIndices: number[] | undefined;
      let previousNativeItems: TranscriptItem[] | undefined;
      if (this.options.syncNative) {
        if (!location) {
          const previous = this.nativeState.get(sessionId);
          if (previous) {
            this.nativeState.delete(sessionId);
            this.options.forgetNative?.(sessionId);
            readChanged = previous.items.length > 0 || previous.revision !== undefined;
          }
          rawItems = [];
        } else {
          const previous = this.nativeState.get(sessionId);
          previousNativeItems = previous?.items;
          const synced = await this.options.syncNative(sessionId, location, previous?.revision);
          if (synced !== undefined) {
            if (synced.missing) {
              readChanged = Boolean(previous && (previous.items.length > 0 || previous.revision !== undefined));
              this.nativeState.set(sessionId, buildNativeCache([], undefined));
              rawItems = [];
            } else if (synced.changed && synced.delta === true) {
              const applied = applyNativeDelta(
                previous,
                synced.upserts ?? [],
                synced.removedIds ?? [],
                synced.revision ?? previous?.revision,
              );
              readChanged = true;
              this.nativeState.set(sessionId, applied.cache);
              rawItems = applied.cache.items;
              deltaChangedIndices = applied.changedIndices;
              if (synced.cwd) this.options.onDirectory?.(sessionId, synced.cwd);
            } else if (synced.changed && Array.isArray(synced.items)) {
              readChanged = true;
              const nextCache = buildNativeCache(synced.items, synced.revision);
              this.nativeState.set(sessionId, nextCache);
              rawItems = nextCache.items;
              if (synced.cwd) this.options.onDirectory?.(sessionId, synced.cwd);
            } else if (previous) {
              previous.revision = synced.revision ?? previous.revision;
              rawItems = previous.items;
            } else {
              const emptyCache = buildNativeCache([], synced.revision);
              this.nativeState.set(sessionId, emptyCache);
              rawItems = emptyCache.items;
            }
          }
        }
      }
      if (rawItems === undefined) {
        let follower = this.followers.get(sessionId);
        if (!follower) {
          follower = new TranscriptFollower(sessionId, this.options.read, this.options.initialBytes);
          this.followers.set(sessionId, follower);
        }
        readChanged = await follower.sync(location);
        rawItems = follower.items();
        const cwd = follower.cwd();
        if (readChanged && cwd) this.options.onDirectory?.(sessionId, cwd);
      }
      if (readChanged) this.options.onRows?.(sessionId, rawItems);
      const version = this.overlayVersions.get(sessionId) ?? 0;
      const held = this.composed.get(sessionId);
      const ended = this.options.ended?.(sessionId) ?? false;
      const overlayChanged = held?.version !== version;
      const endedChanged = held !== undefined && held.ended !== ended;
      const changed = readChanged || overlayChanged || held === undefined || endedChanged;
      if (changed) {
        const overlays = this.options.overlay?.(sessionId) ?? [];
        const composed = composeRows(rawItems, overlays);
        const items = ended ? settleRows(composed) : composed;
        this.composed.set(sessionId, { version, ended, items });
        const canUseDeltaHint =
          deltaChangedIndices !== undefined &&
          overlays.length === 0 &&
          !ended &&
          !overlayChanged &&
          !endedChanged &&
          held !== undefined &&
          previousNativeItems !== undefined &&
          held.items.length === previousNativeItems.length &&
          this.published.get(sessionId) === held.items;
        this.publish(sessionId, items, canUseDeltaHint ? deltaChangedIndices : undefined);
      }
      return { changed };
    })().finally(() => this.syncing.delete(sessionId));
    this.syncing.set(sessionId, read);
    return read;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    if (this.hidden()) {
      this.clearTimer();
      return;
    }
    this.ticking = true;
    try {
      const now = Date.now();
      const due: string[] = [];
      for (const sessionId of [...this.watched]) {
        const entry = this.pollSchedules.get(sessionId);
        if (!entry || entry.nextPollAt <= now) due.push(sessionId);
      }
      if (due.length > 0) {
        const concurrency = Math.max(
          1,
          Math.min(due.length, this.options.maxSyncConcurrency ?? MAX_SYNC_CONCURRENCY),
        );
        let cursor = 0;
        const worker = async (): Promise<void> => {
          while (cursor < due.length) {
            const sessionId = due[cursor]!;
            cursor += 1;
            try {
              const result = await this.synced(sessionId);
              const doneAt = Date.now();
              const entry = this.pollSchedules.get(sessionId);
              if (entry && this.watched.has(sessionId)) {
                entry.idleTicks = result.changed ? 0 : Math.min(entry.idleTicks + 1, MAX_IDLE_BACKOFF_EXP);
                entry.nextPollAt = doneAt + this.pollMs() * 2 ** entry.idleTicks;
              }
            } catch (error) {
              const doneAt = Date.now();
              const entry = this.pollSchedules.get(sessionId);
              if (entry && this.watched.has(sessionId)) {
                entry.idleTicks = Math.min(entry.idleTicks + 1, MAX_IDLE_BACKOFF_EXP);
                entry.nextPollAt = doneAt + this.pollMs() * 2 ** entry.idleTicks;
              }
              this.options.log?.(`could not read the transcript of ${sessionId}`, error);
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
      }
    } finally {
      this.ticking = false;
    }
    if (this.watched.size > 0 && !this.hidden()) this.schedule();
  }

  private publish(sessionId: string, items: TranscriptItem[], deltaChangedIndices?: readonly number[]): void {
    const previous = this.published.get(sessionId);
    if (!previous) return;
    this.published.set(sessionId, items);
    let kept: readonly TranscriptItem[] = previous;
    let changed: readonly number[];
    if (deltaChangedIndices !== undefined) {
      changed = deltaChangedIndices;
    } else {
      const headId = items[0]?.id;
      const trimmed = headId === undefined ? 0 : previous.findIndex((row) => row.id === headId);
      if (trimmed > 0) kept = previous.slice(trimmed);
      if (kept.length > items.length || kept.some((item, index) => items[index]?.id !== item.id)) {
        this.baselines.delete(sessionId);
        this.options.emit({ type: "transcript.invalidated", sessionId });
        return;
      }
      const baseline = trimmed > 0 ? this.baselines.get(sessionId) : undefined;
      const from = baseline?.findIndex((row) => row.id === headId) ?? -1;
      if (from > 0) this.baselines.set(sessionId, baseline!.slice(from));
      const detected: number[] = [];
      for (let index = 0; index < kept.length; index += 1) {
        if (kept[index] !== items[index] && !transcriptItemEqual(kept[index]!, items[index]!)) {
          detected.push(index);
        }
      }
      for (let index = kept.length; index < items.length; index += 1) detected.push(index);
      changed = detected;
    }
    if (changed.length === 0) return;
    const revision = this.revisionValue(sessionId);
    if (changed.length === 1) {
      this.options.emit(
        withTranscriptRevision({ type: "transcript.appended", item: items[changed[0]!]! }, revision),
      );
      return;
    }
    const from = kept.length === 0 ? 0 : Math.min(changed[0]!, kept.length - 1);
    this.options.emit(
      withTranscriptRevision({ type: "transcript.synced", sessionId, items: items.slice(from) }, revision),
    );
  }
}

const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "denied", "cancelled"]);

function settleRows(items: readonly TranscriptItem[]): TranscriptItem[] {
  return items.map((item) => {
    if (item.kind !== "tool" || FINAL_STATUSES.has(item.status)) return item;
    const { permissionOptions: _options, ...row } = item;
    return { ...row, status: "cancelled" };
  });
}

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
