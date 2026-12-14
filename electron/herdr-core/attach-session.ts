/*
 * Adapted from Ovis (https://github.com/devswha/ovis), MIT License, Copyright (c) 2026 devswha
 * (server/herdr-core/attach-session.ts): one viewer's attach to an hc terminal, with the
 * display-query replies, credit-based flow control and cursor-mode tracking `hc attach` has.
 */
/* eslint-disable no-control-regex */
import type { Channel, HcConnection } from "./connection.js";

export const TERMINAL_HISTORY_LINES = 2000;

const ASK_DISPLAY = "\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b]12;?\x1b\\\x1b[16t\x1b[c";
const FOCUS_ON = "\x1b[?1004h";
const FOCUS_OFF = "\x1b[?1004l";
export const CLEAR_HISTORY = "\x1b[?1049l\x1b[3J\x1b[H\x1b[2J";
export const CLEAR_JOINER_HISTORY = "\x1b[?1049l\x1b[3J";
export const CURSOR_KEY = /^\x1b[[O]([ABCDHF])$/;
export const CURSOR_KEY_NAMES: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };

type Display = { fg?: string; bg?: string; cursor?: string; cell?: [number, number] };

function rgb(body: string): string | undefined {
  const parts = /^rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)$/i.exec(body);
  if (!parts) return undefined;
  return `#${parts.slice(1).map((part) => part.slice(0, 2).padEnd(2, part[0]!)).join("").toLowerCase()}`;
}

export function takeReplies(input: string, display: Display): { rest: string; focus: boolean[] } {
  let rest = "";
  const focus: boolean[] = [];
  let at = 0;
  while (at < input.length) {
    const tail = input.slice(at);
    const osc = /^\x1b\](1[012]);([^\x07\x1b]*)(?:\x07|\x1b\\)/.exec(tail);
    if (osc) {
      const color = rgb(osc[2]!);
      if (osc[1] === "10") display.fg = color;
      else if (osc[1] === "11") display.bg = color;
      else display.cursor = color;
      at += osc[0].length;
      continue;
    }
    const cell = /^\x1b\[6;(\d+);(\d+)t/.exec(tail);
    if (cell) {
      display.cell = [Number(cell[2]), Number(cell[1])];
      at += cell[0].length;
      continue;
    }
    const da1 = /^\x1b\[\?[\d;]*c/.exec(tail);
    if (da1) {
      at += da1[0].length;
      continue;
    }
    if (tail.startsWith("\x1b[I") || tail.startsWith("\x1b[O")) {
      focus.push(tail[2] === "I");
      at += 3;
      continue;
    }
    rest += input[at];
    at++;
  }
  return { rest, focus };
}

export interface CoreAttachOptions {
  hc: Pick<HcConnection, "open">;
  terminal: string;
  cols: number;
  rows: number;
  onData: (data: string) => void;
  onExit: (code: number | null, reason?: Record<string, unknown> | null) => void;
  passive?: boolean;
  history?: number;
}

const AUTOMATIC_REPLY = /\x1b\[\d+;\d+R|\x1b\[[>=][\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[\?997;[12]n|\x1b\[\d+(?:;\d+){1,2}t|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g;

export function typedOnly(data: string): string {
  return takeReplies(data, {}).rest.replace(AUTOMATIC_REPLY, "");
}

export class CoreAttachSession {
  readonly replayPrefix = CLEAR_JOINER_HISTORY;
  readonly exited: Promise<void>;
  private channel: Channel | null = null;
  private closed = false;
  private paused = false;
  private owed = 0;
  private typed: { data: string; automatic: boolean }[] = [];
  private display: Display = {};
  private sentDisplay = "{}";
  private readonly ask: (focusOn?: boolean) => void;
  private cols: number;
  private rows: number;
  private readonly end: (code: number | null, reason?: Record<string, unknown> | null) => void;
  private applicationCursor = false;
  private modeParse: "ground" | "escape" | "csi" | "private" | "bang" = "ground";
  private modeParams = "";
  private readonly passive: boolean;

  constructor(options: CoreAttachOptions) {
    this.cols = options.cols;
    this.rows = options.rows;
    this.passive = options.passive === true;
    this.ask = (focusOn = false) => {
      if (!this.passive) options.onData((focusOn ? FOCUS_ON : "") + ASK_DISPLAY);
    };
    let resolve!: () => void;
    this.exited = new Promise<void>((done) => {
      resolve = done;
    });
    const decoder = new TextDecoder();
    let ended = false;
    let first = true;
    this.end = (code, reason) => {
      if (ended) return;
      ended = true;
      this.closed = true;
      const tail = decoder.decode();
      if (tail) options.onData(tail);
      options.onExit(code, reason);
      resolve();
    };
    const passive = this.passive;
    options.hc.open("terminal.attach", {
      terminal: options.terminal,
      cols: options.cols,
      rows: options.rows,
      history: options.history ?? TERMINAL_HISTORY_LINES,
      ...(passive ? { resumed: true } : {}),
    }, {
      credit: "manual",
      onData: (payload) => {
        this.owed += payload.length;
        this.settle();
        let text = decoder.decode(payload, { stream: true });
        this.trackCursorMode(text);
        if (text && first) {
          first = false;
          text = CLEAR_HISTORY + text;
        }
        if (text) options.onData(!passive && text.includes(FOCUS_OFF) ? text + FOCUS_ON : text);
      },
      onClose: (reason) => this.end(typeof reason?.["exit_code"] === "number" ? reason["exit_code"] : null, reason),
    }).then(({ channel }) => {
      if (this.closed) {
        void channel.close().then(() => this.end(null));
        return;
      }
      this.channel = channel;
      if (this.cols !== options.cols || this.rows !== options.rows) channel.resize(this.cols, this.rows);
      for (const { data, automatic } of this.typed) this.send(data, automatic);
      this.typed = [];
      this.settle();
      this.report();
      this.ask(true);
    }, (error: unknown) => {
      console.error(`herdr-core attach for ${options.terminal} failed: ${error instanceof Error ? error.message : String(error)}`);
      this.end(null);
    });
  }

  write(data: string, automatic = false): boolean {
    if (this.closed) return false;
    if (this.passive) {
      if (automatic) return true;
      const typed = typedOnly(data);
      if (!typed) return true;
      const key = CURSOR_KEY.exec(typed);
      const keyed = key ? `${this.applicationCursor ? "\x1bO" : "\x1b["}${key[1]}` : typed;
      if (this.channel) this.send(keyed, false);
      else this.typed.push({ data: keyed, automatic: false });
      return true;
    }
    automatic &&= /^\x1b[^\r\n]*$/.test(data);
    const { rest, focus } = takeReplies(data, this.display);
    this.report();
    for (const focused of focus) {
      this.channel?.focus(focused);
      if (focused) this.ask();
    }
    if (!rest) return true;
    const key = automatic ? null : CURSOR_KEY.exec(rest);
    const typed = key ? `${this.applicationCursor ? "\x1bO" : "\x1b["}${key[1]}` : rest;
    if (this.channel) this.send(typed, automatic);
    else this.typed.push({ data: typed, automatic });
    return true;
  }

  private trackCursorMode(text: string): void {
    let at = this.modeParse === "ground" ? text.indexOf("\x1b") : 0;
    while (at !== -1 && at < text.length) {
      const char = text[at]!;
      if (char === "\x1b") this.modeParse = "escape";
      else {
        switch (this.modeParse) {
          case "ground":
            break;
          case "escape":
            if (char === "c") this.applicationCursor = false;
            this.modeParse = char === "[" ? "csi" : "ground";
            break;
          case "csi":
            this.modeParams = "";
            this.modeParse = char === "?" ? "private" : char === "!" ? "bang" : "ground";
            break;
          case "bang":
            if (char === "p") this.applicationCursor = false;
            this.modeParse = "ground";
            break;
          case "private":
            if (/[\d;:]/.test(char)) {
              if (this.modeParams.length < 256) this.modeParams += char;
              break;
            }
            if ((char === "h" || char === "l") && this.modeParams.split(";").some((param) => /^\d+$/.test(param) && Number(param) === 1)) {
              this.applicationCursor = char === "h";
            }
            this.modeParse = "ground";
            break;
        }
      }
      at = this.modeParse === "ground" ? text.indexOf("\x1b", at + 1) : at + 1;
    }
  }

  private send(data: string, automatic: boolean): void {
    if (automatic) this.channel!.writeAutomatic(data);
    else this.channel!.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.passive) return;
    this.cols = cols;
    this.rows = rows;
    this.channel?.resize(cols, rows);
  }

  winch(): void {}

  get modeCurrent(): boolean {
    return !this.paused;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.settle();
  }

  kill(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.channel) void this.channel.close().then(() => this.end(null));
  }

  leave(): void {
    this.kill();
  }

  private report(): void {
    if (this.passive) return;
    const json = JSON.stringify(this.display);
    if (!this.channel || json === this.sentDisplay) return;
    this.sentDisplay = json;
    this.channel.facts(this.display);
  }

  private settle(): void {
    if (this.paused || !this.channel || this.owed === 0) return;
    this.channel.credit(this.owed);
    this.owed = 0;
  }
}
