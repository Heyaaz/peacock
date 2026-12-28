import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import {
  encodeFrame,
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_RESIZE,
  HC_GENERATION,
  makeFrameReader,
  type Frame,
  type HcTransport,
} from "../../core/herdr-core/connection";
import { Osc7501Scanner, type Osc7501Report } from "../../core/mesh/osc-7501";

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type Listen = (handler: (payload: unknown) => void) => Promise<() => void>;

export interface LocalHcTransportOptions {
  invokeNative?: Invoke;
  listenTerminal?: Listen;
  newId?: () => string;
  appVersion?: string;
}

interface PendingEvent {
  seq: number;
  data: string;
}

interface Attachment {
  channel: number;
  ready: boolean;
  lastSeq: number;
  pending: PendingEvent[];
}

interface EventSubscription {
  channel: number;
  terminal?: string;
  labels?: Record<string, string>;
}

interface HostedTerminal {
  attachments: Map<number, Attachment>;
  transcript: string;
  scanner: Osc7501Scanner;
  reported: boolean;
  status: string | null;
  turn: number;
  exited: boolean;
  replayApplied: boolean;
  statusWaiters: Set<() => void>;
}

interface ByteQueue {
  readable: AsyncIterable<Uint8Array>;
  push: (chunk: Uint8Array) => void;
  close: () => void;
}

function byteQueue(): ByteQueue {
  const queue: Uint8Array[] = [];
  const waiters: Array<(value: IteratorResult<Uint8Array>) => void> = [];
  let closed = false;
  return {
    readable: {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<Uint8Array>> {
            const chunk = queue.shift();
            if (chunk) return Promise.resolve({ done: false, value: chunk });
            if (closed) return Promise.resolve({ done: true, value: undefined });
            return new Promise((resolve) => waiters.push(resolve));
          },
          return(): Promise<IteratorResult<Uint8Array>> {
            closed = true;
            for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    },
    push(chunk) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ done: false, value: chunk });
      else queue.push(chunk);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
  };
}

export function lastLines(text: string, count: number): string {
  if (count <= 0) return "";
  const trailing = text.endsWith("\n");
  const lines = (trailing ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= count) return text;
  return lines.slice(-count).join("\n") + (trailing ? "\n" : "");
}

function clampDimension(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1000, Math.max(1, Math.round(value)));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : undefined;
}

function terminalFromRow(row: Record<string, unknown>) {
  const id = typeof row.id === "string" ? row.id : "";
  const running = row.running === true;
  const title =
    typeof row.title === "string" && row.title.trim()
      ? row.title
      : typeof row.name === "string" && row.name.trim()
        ? row.name
        : id;
  const exitCode = typeof row.exitCode === "number" ? row.exitCode : null;
  const signal = typeof row.signal === "number" ? row.signal : null;
  const created = typeof row.created_ms === "number" ? row.created_ms : Date.now();
  const status = record(row.status);
  return {
    address: id,
    argv: stringArray(row.argv) ?? [],
    cols: clampDimension(row.cols, 80),
    rows: clampDimension(row.rows, 24),
    created_ms: created,
    cwd: typeof row.cwd === "string" ? row.cwd : "~",
    labels: record(row.labels) ?? {},
    name: title,
    title,
    state: running ? "running" : "exited",
    exit_code: running ? null : exitCode,
    finished_ms: running ? null : created,
    signal: running ? null : signal,
    reported: row.reported === true,
    status: status ?? null,
    turn: typeof row.turn === "number" && Number.isFinite(row.turn) ? row.turn : 0,
  };
}

function hcStatusOfReport(report: Osc7501Report): string {
  switch (report.state) {
    case "needs_you":
      return "blocked";
    case "working":
      return "working";
    case "done":
      return "done";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function hcStatusOf(value: unknown): string | null {
  const raw = record(value);
  return typeof raw?.state === "string" && raw.state ? raw.state : null;
}

function keyData(key: string): string {
  const lower = key.toLowerCase();
  const named = KEY_CODES[lower];
  if (named !== undefined) return named;
  if (lower.startsWith("ctrl+") && lower.length === 6) {
    const code = lower.charCodeAt(5);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
  }
  if (lower.startsWith("alt+") && key.length > 4) return `\x1b${key.slice(4)}`;
  return key;
}

const KEY_CODES: Readonly<Record<string, string>> = {
  enter: "\r",
  return: "\r",
  tab: "\t",
  escape: "\x1b",
  esc: "\x1b",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  space: " ",
};

export function createLocalHcTransport(options: LocalHcTransportOptions = {}): HcTransport {
  const invokeNative = options.invokeNative ?? ((command, args) => tauriInvoke<unknown>(command, args));
  const listenTerminal =
    options.listenTerminal ??
    ((handler: (payload: unknown) => void) =>
      tauriListen<unknown>("terminal:event", (event) => handler(event.payload)));
  const newId = options.newId ?? (() => crypto.randomUUID());
  const sink = byteQueue();
  const terminals = new Map<string, HostedTerminal>();
  const attachmentsByChannel = new Map<number, string>();
  const eventSubscriptions = new Map<number, EventSubscription>();
  const pendingSubscriptions = new Map<number, EventSubscription>();
  const knownLabels = new Map<string, Record<string, unknown>>();
  const finishedTerminals = new Set<string>();
  let eventSequence = 0;
  let nextChannel = 1;
  let framed = false;
  let plain = new Uint8Array(0);
  let exitedResolve!: (value: unknown) => void;
  const exited = new Promise<unknown>((resolve) => {
    exitedResolve = resolve;
  });
  let closed = false;
  let listening: Promise<void> | undefined;
  let hostInfo: Promise<{ hostname: string; platform: string }> | undefined;

  const terminalState = (id: string): HostedTerminal => {
    let entry = terminals.get(id);
    if (!entry) {
      entry = {
        attachments: new Map(),
        transcript: "",
        scanner: new Osc7501Scanner(),
        reported: false,
        status: null,
        turn: 0,
        exited: false,
        replayApplied: false,
        statusWaiters: new Set(),
      };
      terminals.set(id, entry);
    }
    return entry;
  };

  const notifyStatus = (entry: HostedTerminal) => {
    for (const waiter of [...entry.statusWaiters]) waiter();
  };

  const applyStatusOutput = (entry: HostedTerminal, data: string) => {
    let changed = false;
    for (const report of entry.scanner.feed(data)) {
      const next = hcStatusOfReport(report);
      if (next === "working" && entry.status !== "working") entry.turn += 1;
      entry.reported = true;
      entry.status = next;
      changed = true;
    }
    if (changed) notifyStatus(entry);
  };

  const syncEntry = (entry: HostedTerminal, info: Record<string, unknown>) => {
    if (!entry.replayApplied && typeof info.replay === "string") {
      if (info.replay) applyStatusOutput(entry, info.replay);
      entry.replayApplied = true;
    }
    const status = hcStatusOf(info.status);
    if (info.reported === true) {
      entry.reported = true;
      if (status) entry.status = status;
    }
    if (typeof info.turn === "number" && Number.isFinite(info.turn))
      entry.turn = Math.max(entry.turn, info.turn);
  };

  const waitFor = (
    entry: HostedTerminal,
    condition: () => boolean,
    timeoutMs: number,
  ): Promise<boolean> => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    if (condition()) {
      resolve(true);
      return promise;
    }
    let settled = false;
    const check = () => {
      if (settled || !condition()) return;
      settled = true;
      clearTimeout(timer);
      entry.statusWaiters.delete(check);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      entry.statusWaiters.delete(check);
      resolve(false);
    }, Math.max(0, timeoutMs));
    entry.statusWaiters.add(check);
    return promise;
  };

  const sendFrame = (channel: number, kind: number, payload: Uint8Array | string) => {
    if (!closed) sink.push(encodeFrame(channel, kind, payload));
  };

  const respond = (id: number, result: unknown) => {
    sendFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id, result }));
  };

  const fail = (id: number, kind: string, message: string) => {
    sendFrame(
      0,
      FRAME_DATA,
      JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { kind } } }),
    );
  };

  const labelsMatch = (subscription: EventSubscription, id: string): boolean => {
    if (subscription.terminal !== undefined && subscription.terminal !== id) return false;
    if (!subscription.labels) return true;
    const labels = knownLabels.get(id);
    return Object.entries(subscription.labels).every(([key, value]) => labels?.[key] === value);
  };

  const pushEvent = (type: string, terminal: string, data: Record<string, unknown>) => {
    if (eventSubscriptions.size === 0) return;
    eventSequence += 1;
    const line = JSON.stringify({ method: "event", params: { type, terminal, seq: eventSequence, data } }) + "\n";
    for (const subscription of eventSubscriptions.values()) {
      if (labelsMatch(subscription, terminal)) sendFrame(subscription.channel, FRAME_DATA, line);
    }
  };

  const pushFinished = (id: string, data: Record<string, unknown>) => {
    if (finishedTerminals.has(id)) return;
    finishedTerminals.add(id);
    pushEvent("finished", id, data);
  };

  const broadcastData = (id: string, data: string, seq: number | undefined) => {
    const entry = terminalState(id);
    for (const attachment of entry.attachments.values()) {
      if (!attachment.ready) {
        if (seq !== undefined) attachment.pending.push({ seq, data });
        continue;
      }
      if (seq !== undefined && seq <= attachment.lastSeq) continue;
      if (seq !== undefined) attachment.lastSeq = seq;
      sendFrame(attachment.channel, FRAME_DATA, data);
    }
  };

  const ensureListening = (): Promise<void> => {
    if (!listening) {
      listening = listenTerminal((payload) => {
        const event = record(payload);
        if (!event || typeof event.id !== "string") return;
        if (event.kind === "output" && typeof event.data === "string" && event.data.length > 0) {
          const entry = terminalState(event.id);
          entry.transcript = (entry.transcript + event.data).slice(-512 * 1024);
          entry.replayApplied = true;
          applyStatusOutput(entry, event.data);
          const seq =
            typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : undefined;
          broadcastData(event.id, event.data, seq);
        } else if (event.kind === "exit") {
          const entry = terminalState(event.id);
          entry.exited = true;
          notifyStatus(entry);
          const reason = JSON.stringify({
            reason: "exited",
            exit_code: typeof event.exitCode === "number" ? event.exitCode : 0,
            ...(typeof event.signal === "number" ? { signal: event.signal } : {}),
          });
          for (const attachment of [...entry.attachments.values()]) {
            sendFrame(attachment.channel, FRAME_CLOSE, reason);
            entry.attachments.delete(attachment.channel);
            attachmentsByChannel.delete(attachment.channel);
          }
          pushFinished(event.id, {
            reason: "exited",
            exit_code: typeof event.exitCode === "number" ? event.exitCode : 0,
            ...(typeof event.signal === "number" ? { signal: event.signal } : {}),
          });
        }
      }).then((stop) => {
        const previous = closeListener;
        closeListener = () => {
          previous();
          stop();
        };
      });
      listening.catch(() => undefined);
    }
    return listening;
  };
  let closeListener = (): void => undefined;

  const home = (): Promise<{ hostname: string; platform: string }> => {
    if (!hostInfo) {
      hostInfo = invokeNative("native_mesh_host_info")
        .then((raw) => {
          const value = record(raw);
          return {
            hostname: typeof value?.hostname === "string" ? value.hostname : "Peacock",
            platform: typeof value?.platform === "string" ? value.platform : "posix",
          };
        })
        .catch(() => ({ hostname: "Peacock", platform: "posix" }));
    }
    return hostInfo;
  };

  const listRows = async (): Promise<Record<string, unknown>[]> => {
    const raw = await invokeNative("terminal_list");
    return Array.isArray(raw)
      ? raw.filter((entry): entry is Record<string, unknown> => record(entry) !== undefined)
      : [];
  };

  const getTerminal = async (id: string) => {
    const row = (await listRows()).find((entry) => entry.id === id);
    if (!row) throw Object.assign(new Error(`terminal ${id} not found`), { kind: "not_found" });
    return terminalFromRow(row);
  };

  const terminalContext = async (id: string) => {
    await ensureListening();
    const row = (await listRows()).find((entry) => entry.id === id);
    if (!row) throw Object.assign(new Error(`terminal ${id} not found`), { kind: "not_found" });
    const entry = terminalState(id);
    syncEntry(entry, row);
    if (row.running !== true) {
      entry.exited = true;
      throw Object.assign(new Error(`terminal ${id} has finished`), { kind: "finished" });
    }
    return { row, entry };
  };

  const runTerminal = async (params: Record<string, unknown>) => {
    const id = `remote-${newId()}`.slice(0, 120);
    await ensureListening();
    const size = record(params.size);
    const labels = record(params.labels) ?? {};
    const title =
      typeof params.name === "string" && params.name.trim()
        ? params.name.trim()
        : typeof params.title === "string" && params.title.trim()
          ? params.title.trim()
          : undefined;
    const raw = await invokeNative("terminal_start", {
      request: {
        id,
        ...(typeof params.cwd === "string" && params.cwd ? { cwd: params.cwd } : {}),
        ...(Array.isArray(params.argv) ? { argv: params.argv } : {}),
        ...(record(params.env) ? { env: params.env } : {}),
        cols: clampDimension(size?.cols, 80),
        rows: clampDimension(size?.rows, 24),
        persistent: true,
        labels,
        ...(title ? { title } : {}),
      },
    });
    const info = record(raw);
    if (!info) throw new Error("terminal_start returned an invalid response");
    const entry = terminalState(id);
    entry.transcript = typeof info.replay === "string" ? info.replay : "";
    entry.replayApplied = false;
    syncEntry(entry, info);
    const created = terminalFromRow({
      id,
      cwd: info.cwd,
      cols: info.cols,
      rows: info.rows,
      argv: params.argv,
      labels,
      title,
      created_ms: Date.now(),
      running: typeof info.exitCode !== "number",
      exitCode: info.exitCode,
      reported: entry.reported,
      status: entry.status ? { state: entry.status } : null,
      turn: entry.turn,
    });
    finishedTerminals.delete(id);
    knownLabels.set(id, labels);
    pushEvent("created", id, created);
    return created;
  };

  const runMethod = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === "hello") {
      const info = await home();
      return {
        version: options.appVersion ?? "0.1.0",
        generation: HC_GENERATION,
        framed: true,
        core: { id: "peacock-local", name: info.hostname },
        methods: [
          "hello",
          "server.status",
          "machine.exec",
          "terminal.list",
          "terminal.get",
          "terminal.run",
          "terminal.attach",
          "terminal.write",
          "terminal.read",
          "terminal.send",
          "terminal.keys",
          "terminal.interrupt",
          "terminal.label",
          "terminal.kill",
          "terminal.rm",
          "events.subscribe",
        ],
        features: ["framed", "attach", "labels"],
      };
    }
    if (method === "server.status") {
      const info = await home();
      const rows = await listRows();
      return {
        core: { id: "peacock-local", name: info.hostname },
        finished: rows.filter((row) => row.running !== true).length,
        holder: null,
        holders: [],
        installed_by: "peacock-native",
        live: rows.filter((row) => row.running === true).length,
        pid: 0,
        uptime_ms: 0,
        version: options.appVersion ?? "0.1.0",
      };
    }
    if (method === "machine.exec") {
      const argv = stringArray(params.argv);
      if (!argv || argv.length === 0) throw new Error("machine.exec requires argv");
      return invokeNative("native_mesh_exec", {
        argv,
        ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
        ...(record(params.env) ? { env: params.env } : {}),
        ...(typeof params.input === "string" ? { input: params.input } : {}),
        ...(typeof params.timeout === "number" ? { timeout: params.timeout } : {}),
      });
    }
    if (method === "terminal.list") {
      const rows = await listRows();
      const wantedLabels = record(params.labels);
      const terminalsList = rows
        .filter(
          (row) =>
            !wantedLabels ||
            Object.entries(wantedLabels).every(
              (entry) => (record(row.labels) ?? {})[entry[0]] === entry[1],
            ),
        )
        .map(terminalFromRow);
      return { hidden_finished: 0, machines: [], terminals: terminalsList };
    }
    if (method === "terminal.get") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      return getTerminal(id);
    }
    if (method === "terminal.run") return runTerminal(params);
    if (method === "terminal.write") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const text = typeof params.text === "string" ? params.text : "";
      await getTerminal(id);
      await invokeNative("terminal_write", { id, data: text });
      return {};
    }
    if (method === "terminal.send") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const text = typeof params.text === "string" ? params.text : "";
      const { entry } = await terminalContext(id);
      const wanted = typeof params.if === "string" && params.if ? params.if : null;
      if (wanted && entry.status !== wanted) {
        throw Object.assign(
          new Error(`terminal ${id} is ${entry.status ?? "unknown"}, not ${wanted}`),
          { kind: "status_mismatch" },
        );
      }
      if (entry.status === "blocked" && params.force !== true) {
        throw Object.assign(new Error(`terminal ${id} is waiting for approval`), { kind: "blocked" });
      }
      await invokeNative("terminal_send", { id, text });
      let started: boolean | null = null;
      if (entry.reported) {
        started =
          entry.status === "working"
            ? true
            : !entry.exited &&
              (await waitFor(
                entry,
                () => entry.exited || entry.status === "working",
                2_000,
              ));
        if (entry.exited) started = false;
      }
      return {
        ...(started === null ? {} : { started }),
        status: entry.status,
        turn: entry.turn,
        wait: null,
      };
    }
    if (method === "terminal.keys") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const keys = stringArray(params.keys) ?? [];
      const { entry } = await terminalContext(id);
      const data = keys.map(keyData).join("");
      if (data) await invokeNative("terminal_keys", { id, data });
      return { status: entry.status, turn: entry.turn };
    }
    if (method === "terminal.interrupt") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const { entry } = await terminalContext(id);
      const reported = entry.reported;
      const key = reported ? "esc" : "ctrl+c";
      await invokeNative("terminal_write", { id, data: reported ? "\x1b" : "\x03" });
      if (entry.exited) return { key, outcome: "exited" };
      if (!reported) return { key, outcome: "unknown" };
      const stopped = () => entry.status === "idle" || entry.status === "done";
      if (stopped()) return { key, outcome: "stopped" };
      const seconds =
        typeof params.timeout === "number" && Number.isFinite(params.timeout)
          ? Math.min(60, Math.max(0.05, params.timeout))
          : 10;
      await waitFor(entry, () => entry.exited || stopped(), seconds * 1_000);
      if (entry.exited) return { key, outcome: "exited" };
      return { key, outcome: stopped() ? "stopped" : "still_working" };
    }
    if (method === "terminal.read") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      await ensureListening();
      const row = (await listRows()).find((entry) => entry.id === id);
      if (!row) throw Object.assign(new Error(`terminal ${id} not found`), { kind: "not_found" });
      const info = record(
        await invokeNative("terminal_start", {
          request: {
            id,
            cols: clampDimension(row.cols, 80),
            rows: clampDimension(row.rows, 24),
            persistent: true,
          },
        }),
      );
      if (info) syncEntry(terminalState(id), info);
      const replay = typeof info?.replay === "string" ? info.replay : terminalState(id).transcript;
      const lines =
        typeof params.lines === "number" && params.lines > 0 ? Math.floor(params.lines) : 1000;
      return {
        complete: true,
        how: "replay",
        text: replay
          .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "gu"), "")
          .split(/\r?\n/u)
          .slice(-lines)
          .join("\n"),
      };
    }
    if (method === "terminal.label") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const labels = record(params.labels);
      if (!labels) throw new Error("terminal.label requires labels");
      const info = record(await invokeNative("terminal_label", { id, labels }));
      if (!info) throw new Error("terminal_label returned an invalid response");
      knownLabels.set(id, record(info.labels) ?? labels);
      return terminalFromRow(info);
    }
    if (method === "terminal.kill") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      const row = (await listRows()).find((entry) => entry.id === id);
      if (!row) throw Object.assign(new Error(`terminal ${id} not found`), { kind: "not_found" });
      await invokeNative("terminal_kill", { id });
      const entry = terminalState(id);
      for (const attachment of [...entry.attachments.values()]) {
        sendFrame(attachment.channel, FRAME_CLOSE, JSON.stringify({ reason: "killed" }));
        entry.attachments.delete(attachment.channel);
        attachmentsByChannel.delete(attachment.channel);
      }
      pushFinished(id, { reason: "killed", exit_code: null });
      return { ...terminalFromRow({ ...row, running: false, exitCode: null }), reason: "killed" };
    }
    if (method === "terminal.rm") {
      const id = typeof params.terminal === "string" ? params.terminal : "";
      try {
        await invokeNative("terminal_kill", { id });
      } catch {
      }
      terminals.delete(id);
      finishedTerminals.delete(id);
      knownLabels.delete(id);
      pushEvent("removed", id, {});
      return { removed: id };
    }
    if (method === "events.subscribe") {
      await ensureListening();
      const rows = await listRows();
      for (const row of rows) {
        if (typeof row.id === "string") knownLabels.set(row.id, record(row.labels) ?? {});
      }
      const filterLabels = record(params.labels);
      const subscription: EventSubscription = {
        channel: nextChannel++,
        ...(typeof params.terminal === "string" && params.terminal ? { terminal: params.terminal } : {}),
        ...(filterLabels
          ? {
              labels: Object.fromEntries(
                Object.entries(filterLabels).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
              ),
            }
          : {}),
      };
      const visible = rows.filter((row) => typeof row.id === "string" && labelsMatch(subscription, row.id));
      pendingSubscriptions.set(subscription.channel, subscription);
      return { channel: subscription.channel, seq: eventSequence, terminals: visible.map(terminalFromRow) };
    }
    if (method === "server.stop" || method === "server.restart") {
      throw Object.assign(new Error("local host tunnel is managed by Peacock"), { kind: "unsupported" });
    }
    throw Object.assign(new Error(`unknown hc method: ${method}`), { kind: "not_found" });
  };

  const attachChannel = async (id: number, params: Record<string, unknown>) => {
    const terminalId = typeof params.terminal === "string" ? params.terminal : "";
    const row = (await listRows()).find((entry) => entry.id === terminalId);
    if (!row) throw Object.assign(new Error(`terminal ${terminalId} not found`), { kind: "not_found" });
    const passive = params.resumed === true || params.observe === true;
    const cols = passive ? clampDimension(row.cols, 80) : clampDimension(params.cols, clampDimension(row.cols, 80));
    const rows = passive ? clampDimension(row.rows, 24) : clampDimension(params.rows, clampDimension(row.rows, 24));
    const history =
      typeof params.history === "number" && Number.isFinite(params.history)
        ? Math.max(0, Math.floor(params.history))
        : undefined;
    const channel = nextChannel++;
    const entry = terminalState(terminalId);
    const attachment: Attachment = { channel, ready: false, lastSeq: 0, pending: [] };
    entry.attachments.set(channel, attachment);
    attachmentsByChannel.set(channel, terminalId);
    await ensureListening();
    try {
      const raw = await invokeNative("terminal_start", {
        request: { id: terminalId, cols, rows, persistent: row.running === true },
      });
      const info = record(raw);
      if (!info) throw new Error("terminal_start returned an invalid response");
      syncEntry(entry, info);
      const terminal = terminalFromRow({
        ...row,
        cols: info.cols,
        rows: info.rows,
        cwd: info.cwd,
        reported: entry.reported,
        status: entry.status ? { state: entry.status } : null,
        turn: entry.turn,
      });
      respond(id, {
        automatic_input: false,
        channel,
        resize_notifications: true,
        terminal,
      });
      attachment.lastSeq =
        typeof info.replaySeq === "number" && Number.isFinite(info.replaySeq) ? info.replaySeq : 0;
      attachment.ready = true;
      if (typeof info.replay === "string" && info.replay.length > 0) {
        const replay = history === undefined ? info.replay : lastLines(info.replay, history);
        if (replay) sendFrame(channel, FRAME_DATA, replay);
      }
      for (const pending of attachment.pending.sort((left, right) => left.seq - right.seq)) {
        if (pending.seq <= attachment.lastSeq) continue;
        attachment.lastSeq = pending.seq;
        sendFrame(channel, FRAME_DATA, pending.data);
      }
      attachment.pending.length = 0;
    } catch (error) {
      entry.attachments.delete(channel);
      attachmentsByChannel.delete(channel);
      throw error;
    }
  };

  const handleFrame = (frame: Frame) => {
    if (frame.channel === 0) {
      if (frame.kind !== FRAME_DATA) return;
      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(frame.payload));
        message = record(parsed) ?? {};
      } catch {
        return;
      }
      if (typeof message.id !== "number") return;
      const id = message.id;
      const method = typeof message.method === "string" ? message.method : "";
      const params = record(message.params) ?? {};
      if (method === "terminal.attach" || method === "events.subscribe") {
        const operation = method === "terminal.attach" ? attachChannel(id, params) : runMethod(method, params);
        void operation.then(
          (result) => {
            if (method !== "events.subscribe") return;
            respond(id, result);
            const channel = record(result)?.channel;
            const subscription = typeof channel === "number" ? pendingSubscriptions.get(channel) : undefined;
            if (subscription) {
              pendingSubscriptions.delete(subscription.channel);
              eventSubscriptions.set(subscription.channel, subscription);
            }
          },
          (error: unknown) => {
            const kind =
              typeof error === "object" && error !== null && "kind" in error
                ? String((error as { kind: unknown }).kind)
                : "error";
            fail(id, kind, error instanceof Error ? error.message : String(error));
          },
        );
        return;
      }
      void runMethod(method, params).then(
        (result) => respond(id, result),
        (error: unknown) => {
          const kind =
            typeof error === "object" && error !== null && "kind" in error
              ? String((error as { kind: unknown }).kind)
              : "error";
          fail(id, kind, error instanceof Error ? error.message : String(error));
        },
      );
      return;
    }
    if (eventSubscriptions.has(frame.channel)) {
      if (frame.kind === FRAME_CLOSE) {
        eventSubscriptions.delete(frame.channel);
        sendFrame(frame.channel, FRAME_CLOSE, "");
      }
      return;
    }
    const terminalId = attachmentsByChannel.get(frame.channel);
    if (!terminalId) return;
    if (frame.kind === FRAME_DATA || frame.kind === FRAME_AUTOMATIC_INPUT) {
      const data = new TextDecoder().decode(frame.payload);
      if (data) void invokeNative("terminal_write", { id: terminalId, data }).catch(() => undefined);
    } else if (frame.kind === FRAME_RESIZE && frame.payload.length >= 4) {
      const view = new DataView(frame.payload.buffer, frame.payload.byteOffset, 4);
      const cols = clampDimension(view.getUint16(0, true), 80);
      const rows = clampDimension(view.getUint16(2, true), 24);
      void invokeNative("terminal_resize", { id: terminalId, cols, rows }).catch(() => undefined);
    } else if (frame.kind === FRAME_CLOSE) {
      terminalState(terminalId).attachments.delete(frame.channel);
      attachmentsByChannel.delete(frame.channel);
      sendFrame(frame.channel, FRAME_CLOSE, "");
    }
  };

  const readFrames = makeFrameReader(handleFrame, () => undefined);

  const close = (reason: unknown) => {
    if (closed) return;
    closed = true;
    closeListener();
    sink.close();
    exitedResolve(reason);
  };

  return {
    readable: sink.readable,
    exited,
    write(bytes: Uint8Array) {
      if (closed) return;
      if (!framed) {
        const combined = new Uint8Array(plain.length + bytes.length);
        combined.set(plain);
        combined.set(bytes, plain.length);
        const newline = combined.indexOf(0x0a);
        if (newline === -1) {
          plain = combined;
          return;
        }
        const line = new TextDecoder().decode(combined.subarray(0, newline));
        plain = new Uint8Array(0);
        framed = true;
        let message: Record<string, unknown>;
        try {
          message = record(JSON.parse(line)) ?? {};
        } catch {
          close("bad_hello");
          return;
        }
        const id = typeof message.id === "number" ? message.id : 0;
        void runMethod("hello", record(message.params) ?? {}).then(
          (result) => {
            if (closed) return;
            const encoded = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
            sink.push(encoded);
          },
          () => close("hello_failed"),
        );
        if (combined.length > newline + 1) readFrames(combined.subarray(newline + 1));
        return;
      }
      readFrames(bytes);
    },
    kill() {
      close(0);
    },
  };
}
