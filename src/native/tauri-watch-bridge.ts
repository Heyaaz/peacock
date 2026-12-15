import { invoke } from "@tauri-apps/api/core";
import {
  DEFAULT_WATCH_DIGEST_CADENCE,
  WATCH_DELIVERIES,
  WATCH_DIGEST_CADENCES,
  WATCH_DIGEST_INTERVAL_MS,
  WATCH_INTERVAL_MS,
  WATCH_NOTE_LIMIT,
  WATCH_NOT_USEFUL_REASONS,
  type PullWatch,
  type PullWatchInput,
  type WatchDelivery,
  type WatchDesktopBridge,
  type WatchDigestCadence,
  type WatchFeedbackInput,
  type WatchFinding,
  type WatchMute,
  type WatchNotUsefulReason,
  type WatchState,
} from "../../shared/watch-ipc";
import { classifyGithubFailure } from "../../shared/repo-service-core";
import {
  applyFailure,
  applyFeedback,
  applyLook,
  applyResume,
  dismissFinding,
  isDue,
  markSeen,
  parsePullSnapshot,
  PULL_WATCH_FIELDS,
  removeMute,
  type PullSnapshot,
  type WatchRecord,
} from "../../shared/watch-diff";
import { getLanguage } from "../i18n";
import {
  nativeStoreRead,
  nativeStoreWrite,
} from "./native-bridge";
import {
  noticeMessage,
  noticeText,
  type NoticeLanguage,
  type WatchNoticeText,
} from "./watch-notice";

const STATE_FILE = "watch-state.json";
const RETRY_MS = 10 * 60_000;
const TICK_MS = 5 * 60_000;
const START_DELAY_MS = 20_000;
const WAKE_DELAY_MS = 30_000;
const HEARTBEAT_MS = 15_000;
const SKIPPED_LIMIT = 100;
const RECORD_FILE = /^[0-9a-f-]{36}\.json$/u;
const GITHUB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

interface StoredWatchState {
  enabled: boolean;
  digestCadence: WatchDigestCadence;
  lastDigestAt?: string;
  records: WatchRecord[];
  skipped?: unknown[];
}

function isRepository(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => GITHUB_NAME.test(part));
}

function oneLine(value: string, limit: number): string {
  return value.replace(/[\r\n\t\0]+/gu, " ").trim().slice(0, limit);
}

function validateWatchId(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 100)
    throw new Error("invalid watch id");
  return value;
}

function validatePullWatchInput(input: unknown): PullWatchInput {
  if (!input || typeof input !== "object") throw new Error("invalid watch");
  const value = input as Record<string, unknown>;
  if (!isRepository(value.repo)) throw new Error("invalid watch repository");
  if (
    typeof value.number !== "number" ||
    !Number.isSafeInteger(value.number) ||
    value.number <= 0
  )
    throw new Error("invalid pull request number");
  const title = typeof value.title === "string" ? oneLine(value.title, 256) : "";
  const workspace =
    typeof value.workspace === "string" &&
    value.workspace.length > 0 &&
    value.workspace.length <= 4096 &&
    !value.workspace.includes("\0")
      ? value.workspace
      : undefined;
  return { repo: value.repo, number: value.number, title, ...(workspace ? { workspace } : {}) };
}

function validateWatchOptions(input: unknown): { ci: boolean; reviews: boolean } {
  if (!input || typeof input !== "object") throw new Error("invalid watch options");
  const { ci, reviews } = input as Record<string, unknown>;
  if (typeof ci !== "boolean" || typeof reviews !== "boolean")
    throw new Error("invalid watch options");
  if (!ci && !reviews) throw new Error("a watch has to look at CI or reviews");
  return { ci, reviews };
}

function validateWatchMute(input: unknown): WatchMute {
  if (!input || typeof input !== "object") throw new Error("invalid mute");
  const value = input as Record<string, unknown>;
  if (
    value.kind === "check" &&
    typeof value.name === "string" &&
    value.name &&
    value.name.length <= 200
  )
    return { kind: "check", name: value.name };
  if (
    value.kind === "reviewer" &&
    typeof value.login === "string" &&
    value.login &&
    value.login.length <= 200
  )
    return { kind: "reviewer", login: value.login };
  throw new Error("invalid mute");
}

function validateWatchDelivery(input: unknown): WatchDelivery {
  if (!(WATCH_DELIVERIES as readonly unknown[]).includes(input))
    throw new Error("invalid watch delivery");
  return input as WatchDelivery;
}

function validateDigestCadence(input: unknown): WatchDigestCadence {
  if (!(WATCH_DIGEST_CADENCES as readonly unknown[]).includes(input))
    throw new Error("invalid digest cadence");
  return input as WatchDigestCadence;
}

function validateFindingIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 500)
    throw new Error("invalid finding ids");
  return input.map(validateWatchId);
}

function validateWatchFeedback(input: unknown): WatchFeedbackInput {
  if (!input || typeof input !== "object") throw new Error("invalid feedback");
  const value = input as Record<string, unknown>;
  const findingId = validateWatchId(value.findingId);
  if (value.verdict !== "useful" && value.verdict !== "not-useful")
    throw new Error("invalid feedback");
  let reasons: WatchNotUsefulReason[] | undefined;
  if (value.reasons !== undefined) {
    if (
      !Array.isArray(value.reasons) ||
      value.reasons.length > WATCH_NOT_USEFUL_REASONS.length * 2
    )
      throw new Error("invalid feedback reasons");
    reasons = value.reasons.map((reason) => {
      if (!(WATCH_NOT_USEFUL_REASONS as readonly unknown[]).includes(reason))
        throw new Error("invalid feedback reason");
      return reason as WatchNotUsefulReason;
    });
  }
  if (
    value.note !== undefined &&
    (typeof value.note !== "string" || value.note.length > WATCH_NOTE_LIMIT * 4)
  )
    throw new Error("invalid feedback note");
  return {
    findingId,
    verdict: value.verdict,
    ...(reasons ? { reasons } : {}),
    ...(typeof value.note === "string" ? { note: value.note } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(raw: unknown): WatchRecord | undefined {
  if (!isPlainObject(raw)) return undefined;
  const record = raw as Partial<WatchRecord>;
  const watch = record.watch;
  if (record.version !== 1 || !isPlainObject(watch) || typeof watch.id !== "string" || !watch.id || watch.id.length > 100)
    return undefined;
  if (
    !isRepository(watch.repo) ||
    typeof watch.number !== "number" ||
    !Number.isSafeInteger(watch.number) ||
    watch.number <= 0 ||
    !Array.isArray(record.findings)
  )
    return undefined;
  if (!Array.isArray(watch.mutes) || !Array.isArray(watch.notes)) return undefined;
  if (!(WATCH_DELIVERIES as readonly unknown[]).includes(watch.delivery))
    watch.delivery = "immediate";
  return record as WatchRecord;
}

function waitingForDigest(finding: WatchFinding): boolean {
  return (
    finding.delivery === "digest" &&
    !finding.digestId &&
    !finding.dismissedAt &&
    finding.resolution !== "superseded"
  );
}

export interface TauriWatchOptions {
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
  runGh?: (watch: Pick<PullWatch, "repo" | "number">) => Promise<unknown>;
  now?: () => number;
  newId?: () => string;
  notify?: (state: WatchState) => void;
  announce?: (message: string, notice?: WatchNoticeText) => void;
  language?: () => NoticeLanguage;
  log?: (message: string) => void;
  subscribeWake?: (wake: () => void) => () => void;
  wakeDelayMs?: number;
  tickMs?: number;
  startDelayMs?: number;
  startTimer?: boolean;
  invokeNative?: typeof invoke;
}

export function browserWakeSource(now: () => number): (wake: () => void) => () => void {
  return (wake) => {
    if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
    const onVisible = (): void => {
      if (document.visibilityState === "visible") wake();
    };
    let last = now();
    const heartbeat = setInterval(() => {
      const current = now();
      if (current - last > HEARTBEAT_MS * 3) wake();
      last = current;
    }, HEARTBEAT_MS);
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(heartbeat);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisible);
    };
  };
}

export function createTauriWatchBridge(options: TauriWatchOptions = {}): WatchDesktopBridge {
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const invokeNative = options.invokeNative ?? invoke;
  const language = options.language ?? ((): NoticeLanguage => getLanguage());
  const log = options.log ?? ((message: string): void => console.warn(`watch: ${message}`));
  const subscribeWake = options.subscribeWake ?? browserWakeSource(now);
  const runGh =
    options.runGh ??
    (async (watch) => {
      const raw = await invokeNative<{
        stdout?: unknown;
        stderr?: unknown;
        code?: unknown;
      }>("native_repo_run", {
        program: "gh",
        args: [
          "pr",
          "view",
          String(watch.number),
          "--repo",
          watch.repo,
          "--json",
          PULL_WATCH_FIELDS,
        ],
        cwd: null,
        timeoutMs: 25_000,
        keepTail: null,
      });
      const code = typeof raw?.code === "number" ? raw.code : 0;
      if (code !== 0) {
        const stderr = typeof raw?.stderr === "string" ? raw.stderr : "";
        const stdout = typeof raw?.stdout === "string" ? raw.stdout : "";
        throw new Error(stderr.trim() || stdout.trim() || `gh exited with code ${code}`);
      }
      try {
        return JSON.parse(typeof raw?.stdout === "string" ? raw.stdout : "");
      } catch {
        throw new Error("gh 응답을 읽지 못했습니다");
      }
    });
  const listeners = new Set<(state: WatchState) => void>();
  let state: StoredWatchState | undefined;
  let loading: Promise<StoredWatchState> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let soonTimer: ReturnType<typeof setTimeout> | undefined;
  let ticking: Promise<void> | undefined;
  let again = false;

  const loadState = async (): Promise<StoredWatchState> => {
    const raw = await readStore(STATE_FILE);
    let parsed: Record<string, unknown> = {};
    if (raw !== null && raw !== undefined) {
      let value: unknown;
      let failure: string | undefined;
      try {
        value = JSON.parse(raw);
      } catch {
        failure = "watch state could not be parsed";
      }
      if (failure === undefined && !isPlainObject(value)) failure = "watch state is not an object";
      if (failure !== undefined) {
        const backup = `watch-state-corrupt-${now()}.json`;
        await writeStore(backup, raw);
        log(`${failure}; the original was kept as ${backup} and the defaults are used`);
      } else {
        parsed = value as Record<string, unknown>;
      }
    }
    const skipped: unknown[] = Array.isArray(parsed.skipped)
      ? parsed.skipped.slice(0, SKIPPED_LIMIT)
      : [];
    const skip = (entry: unknown, reason: string): void => {
      log(`${reason}; the entry is skipped and kept`);
      if (skipped.length < SKIPPED_LIMIT) skipped.push(entry);
    };
    const records = new Map<string, WatchRecord>();
    if (parsed.records !== undefined && !Array.isArray(parsed.records))
      skip(parsed.records, "watch state records are invalid");
    if (Array.isArray(parsed.records)) {
      for (const entry of parsed.records) {
        const valid = parseRecord(entry);
        if (!valid) skip(entry, "watch state contains an invalid record");
        else records.set(valid.watch.id, valid);
      }
    }
    if (parsed.recordFiles !== undefined && !Array.isArray(parsed.recordFiles))
      skip(parsed.recordFiles, "watch state record list is invalid");
    if (Array.isArray(parsed.recordFiles)) {
      for (const name of parsed.recordFiles) {
        if (typeof name !== "string" || !RECORD_FILE.test(name)) {
          skip(name, "watch state contains an invalid record file name");
          continue;
        }
        let rawRecord: string | null;
        try {
          rawRecord = await readStore(`watch-${name}`);
        } catch (error) {
          skip({ recordFile: name }, `watch record file ${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (!rawRecord) {
          skip({ recordFile: name }, `watch record file ${name} is missing`);
          continue;
        }
        let value: unknown;
        try {
          value = JSON.parse(rawRecord);
        } catch {
          skip({ recordFile: name }, `watch record file ${name} could not be parsed`);
          continue;
        }
        const valid = parseRecord(value);
        const id = name.slice(0, -".json".length);
        if (!valid || valid.watch.id !== id) skip(value, `watch record file ${name} is invalid`);
        else records.set(valid.watch.id, valid);
      }
    }
    const lastDigestAt =
      typeof parsed.lastDigestAt === "string" && Number.isFinite(Date.parse(parsed.lastDigestAt))
        ? parsed.lastDigestAt
        : undefined;
    const loaded: StoredWatchState = {
      enabled: parsed.enabled !== false,
      digestCadence: (WATCH_DIGEST_CADENCES as readonly unknown[]).includes(
        parsed.digestCadence,
      )
        ? (parsed.digestCadence as WatchDigestCadence)
        : DEFAULT_WATCH_DIGEST_CADENCE,
      ...(lastDigestAt ? { lastDigestAt } : {}),
      records: [...records.values()],
      ...(skipped.length > 0 ? { skipped } : {}),
    };
    if (!loaded.lastDigestAt) {
      loaded.lastDigestAt = new Date(now()).toISOString();
      await writeStore(STATE_FILE, JSON.stringify(loaded));
    }
    return loaded;
  };

  const ensureLoaded = (): Promise<StoredWatchState> => {
    if (state) return Promise.resolve(state);
    if (!loading) {
      const pending = loadState().then((loaded) => {
        if (!state) state = loaded;
        return loaded;
      });
      loading = pending;
      pending.then(
        () => {
          if (loading === pending) loading = undefined;
        },
        () => {
          if (loading === pending) loading = undefined;
        },
      );
    }
    return loading;
  };

  const commit = async (next: StoredWatchState): Promise<void> => {
    for (const record of next.records) {
      if (!parseRecord(record)) throw new Error("watch state contains an invalid record");
    }
    await writeStore(STATE_FILE, JSON.stringify(next));
    state = next;
  };

  const withRecord = (current: StoredWatchState, record: WatchRecord): StoredWatchState => {
    const records = [...current.records];
    const index = records.findIndex((candidate) => candidate.watch.id === record.watch.id);
    if (index >= 0) records[index] = record;
    else records.push(record);
    return { ...current, records };
  };

  const watchState = (current: StoredWatchState): WatchState => {
    const records = current.records;
    const findings = records.flatMap((record) => record.findings);
    const last = current.lastDigestAt ? Date.parse(current.lastDigestAt) : NaN;
    const next = Number.isFinite(last)
      ? new Date(last + WATCH_DIGEST_INTERVAL_MS[current.digestCadence]).toISOString()
      : undefined;
    return {
      enabled: current.enabled,
      digestCadence: current.digestCadence,
      ...(current.lastDigestAt ? { lastDigestAt: current.lastDigestAt } : {}),
      ...(next ? { nextDigestAt: next } : {}),
      watches: records
        .map((record) => record.watch)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
      findings: findings.sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt),
      ),
    };
  };

  const changed = async (): Promise<void> => {
    const current = await ensureLoaded();
    const next = watchState(current);
    options.notify?.(next);
    for (const listener of [...listeners]) listener(next);
  };

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(() => ensureLoaded()).then(work);
    chain = run.catch(() => undefined);
    return run;
  };

  const change = (
    id: string,
    update: (record: WatchRecord) => WatchRecord,
    lookSoon = false,
  ): Promise<PullWatch> =>
    exclusive(async () => {
      const current = await ensureLoaded();
      const record = current.records.find((candidate) => candidate.watch.id === id);
      if (!record) throw new Error("watch not found");
      const next = update(record);
      await commit(withRecord(current, next));
      await changed();
      if (lookSoon) scheduleSoon();
      return next.watch;
    });

  const tell = (notice: Parameters<typeof noticeText>[0]): void => {
    if (!options.announce) return;
    try {
      const text = noticeText(notice, language());
      options.announce(noticeMessage(text), text);
    } catch (error) {
      log(`watch notice could not be shown: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const announceFindings = (before: WatchRecord, after: WatchRecord): void => {
    const known = new Set(before.findings.map((finding) => finding.id));
    const fresh = after.findings.filter(
      (finding) =>
        !known.has(finding.id) && finding.delivery === "immediate" && !finding.dismissedAt,
    );
    if (fresh.length === 0) return;
    tell({ kind: "findings", watch: after.watch, findings: fresh });
  };

  const look = async (id: string): Promise<void> => {
    const current = await ensureLoaded();
    const before = current.records.find((candidate) => candidate.watch.id === id);
    if (!before || !current.enabled || !isDue(before.watch, now())) return;
    let snapshot: PullSnapshot | undefined;
    let failure: ReturnType<typeof classifyGithubFailure> | undefined;
    try {
      snapshot = parsePullSnapshot(await runGh(before.watch));
    } catch (error) {
      failure = classifyGithubFailure(error);
    }
    await exclusive(async () => {
      const loaded = await ensureLoaded();
      const record = loaded.records.find((candidate) => candidate.watch.id === id);
      if (!record || record.watch.status !== "active" || !loaded.enabled) return;
      if (!snapshot && !failure) return;
      const context = {
        now: now(),
        newId,
        intervalMs: WATCH_INTERVAL_MS,
        retryMs: RETRY_MS,
      };
      const next = snapshot
        ? applyLook(record, snapshot, context)
        : applyFailure(record, failure!, context);
      await commit(withRecord(loaded, next));
      await changed();
      announceFindings(record, next);
    });
  };

  const digestIfDue = async (): Promise<void> => {
    await exclusive(async () => {
      const current = await ensureLoaded();
      if (!current.enabled) return;
      const last = current.lastDigestAt ? Date.parse(current.lastDigestAt) : NaN;
      if (!Number.isFinite(last)) return;
      const at = now();
      if (last + WATCH_DIGEST_INTERVAL_MS[current.digestCadence] > at) return;
      const digestId = newId();
      const digestIso = new Date(at).toISOString();
      let gathered = 0;
      let unseen = 0;
      const records = current.records.map((record) => {
        if (!record.findings.some(waitingForDigest)) return record;
        return {
          ...record,
          findings: record.findings.map((finding) => {
            if (!waitingForDigest(finding)) return finding;
            gathered += 1;
            if (!finding.seenAt && !finding.resolvedAt) unseen += 1;
            return { ...finding, digestId, digestedAt: digestIso };
          }),
        };
      });
      const next: StoredWatchState = { ...current, lastDigestAt: digestIso, records };
      await commit(next);
      if (gathered > 0) {
        await changed();
        if (unseen > 0) tell({ kind: "digest", count: unseen });
      }
    });
  };

  const tickNow = async (): Promise<void> => {
    await ensureLoaded();
    do {
      again = false;
      const current = await ensureLoaded();
      if (!current.enabled) return;
      const due = current.records
        .filter((record) => isDue(record.watch, now()))
        .map((record) => record.watch.id);
      for (const id of due) {
        if (!(await ensureLoaded()).enabled) return;
        try {
          await look(id);
        } catch (error) {
          log(`watch ${id} could not be updated: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } while (again);
    if (!(await ensureLoaded()).enabled) return;
    try {
      await digestIfDue();
    } catch (error) {
      log(`watch digest could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const tick = async (): Promise<void> => {
    if (ticking) {
      again = true;
      return ticking;
    }
    ticking = tickNow().finally(() => {
      ticking = undefined;
    });
    return ticking;
  };

  const scheduleSoon = (delayMs = 0): void => {
    if (!timer) return;
    clearTimeout(soonTimer);
    soonTimer = setTimeout(() => {
      soonTimer = undefined;
      void tick().catch(() => undefined);
    }, delayMs);
    soonTimer.unref?.();
  };

  const wake = (): void => {
    if (!timer || soonTimer) return;
    scheduleSoon(options.wakeDelayMs ?? WAKE_DELAY_MS);
  };

  const ensureTimer = async (): Promise<void> => {
    await ensureLoaded();
    if (options.startTimer === false || timer) return;
    timer = setInterval(() => {
      void tick().catch(() => undefined);
    }, options.tickMs ?? TICK_MS);
    timer.unref?.();
    scheduleSoon(options.startDelayMs ?? START_DELAY_MS);
    subscribeWake(wake);
  };

  const bridge: WatchDesktopBridge & { tick?: () => Promise<void> } = {
    async read() {
      const current = await ensureLoaded();
      void ensureTimer().catch(() => undefined);
      return watchState(current);
    },
    async create(input) {
      const valid = validatePullWatchInput(input);
      return exclusive(async () => {
        const current = await ensureLoaded();
        const at = new Date(now()).toISOString();
        const existing = current.records.find(
          (record) =>
            record.watch.repo.toLowerCase() === valid.repo.toLowerCase() &&
            record.watch.number === valid.number,
        );
        let record: WatchRecord;
        if (existing) {
          const resumed =
            existing.watch.status === "active" ? existing : applyResume(existing, now());
          record = {
            ...resumed,
            watch: {
              ...resumed.watch,
              title: valid.title || resumed.watch.title,
              ...(valid.workspace ? { workspace: valid.workspace } : {}),
            },
          };
        } else {
          record = {
            version: 1,
            watch: {
              id: newId(),
              repo: valid.repo,
              number: valid.number,
              title: valid.title,
              url: `https://github.com/${valid.repo}/pull/${valid.number}`,
              ...(valid.workspace ? { workspace: valid.workspace } : {}),
              ci: true,
              reviews: true,
              delivery: "immediate",
              status: "active",
              mutes: [],
              notes: [],
              baselined: false,
              createdAt: at,
            },
            findings: [],
          };
        }
        await commit(withRecord(current, record));
        await changed();
        await ensureTimer();
        scheduleSoon();
        return record.watch;
      });
    },
    async remove(id) {
      validateWatchId(id);
      await exclusive(async () => {
        const current = await ensureLoaded();
        const records = current.records.filter((record) => record.watch.id !== id);
        if (records.length === current.records.length) return;
        await commit({ ...current, records });
        await changed();
      });
    },
    resume(id) {
      validateWatchId(id);
      return change(id, (record) => applyResume(record, now()), true);
    },
    setOptions(id, pair) {
      validateWatchId(id);
      const valid = validateWatchOptions(pair);
      return change(id, (record) => ({
        ...record,
        watch: { ...record.watch, ...valid },
      }));
    },
    unmute(id, mute) {
      validateWatchId(id);
      const valid = validateWatchMute(mute);
      return change(id, (record) => removeMute(record, valid));
    },
    async setEnabled(enabled) {
      if (typeof enabled !== "boolean") throw new Error("invalid enabled flag");
      return exclusive(async () => {
        const current = await ensureLoaded();
        await commit({ ...current, enabled });
        await changed();
        if (enabled) scheduleSoon();
        return enabled;
      });
    },
    setDelivery(id, delivery) {
      validateWatchId(id);
      const valid = validateWatchDelivery(delivery);
      return change(id, (record) => ({
        ...record,
        watch: { ...record.watch, delivery: valid },
      }));
    },
    async setDigestCadence(cadence) {
      const valid = validateDigestCadence(cadence);
      return exclusive(async () => {
        const current = await ensureLoaded();
        await commit({ ...current, digestCadence: valid });
        await changed();
        scheduleSoon();
        return valid;
      });
    },
    async markSeen(ids) {
      const wanted = new Set(validateFindingIds(ids));
      await exclusive(async () => {
        const current = await ensureLoaded();
        let touched = false;
        const records = current.records.map((record) => {
          const next = markSeen(record, wanted, now());
          if (next === record) return record;
          touched = true;
          return next;
        });
        if (!touched) return;
        await commit({ ...current, records });
        await changed();
      });
    },
    async feedback(input) {
      const valid = validateWatchFeedback(input);
      await exclusive(async () => {
        const current = await ensureLoaded();
        for (let index = 0; index < current.records.length; index += 1) {
          const next = applyFeedback(current.records[index]!, valid, now());
          if (!next) continue;
          const records = [...current.records];
          records[index] = next;
          await commit({ ...current, records });
          await changed();
          return;
        }
        throw new Error("finding not found");
      });
    },
    async dismiss(findingId) {
      validateWatchId(findingId);
      await exclusive(async () => {
        const current = await ensureLoaded();
        const record = current.records.find((candidate) =>
          candidate.findings.some((finding) => finding.id === findingId),
        );
        if (!record) throw new Error("finding not found");
        await commit(withRecord(current, dismissFinding(record, findingId, now())));
        await changed();
      });
    },
    onChanged(listener) {
      listeners.add(listener);
      void ensureTimer().catch(() => undefined);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  Object.defineProperty(bridge, "tick", {
    value: tick,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(bridge, "wake", {
    value: wake,
    enumerable: false,
    configurable: true,
  });
  void ensureLoaded().catch(() => undefined);
  return bridge;
}
