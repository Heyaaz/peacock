import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
// wterm's stylesheet (its package exports it as `@wterm/dom/css` too, which TypeScript cannot resolve)
import "@wterm/dom/src/terminal.css";
import type { WTerm } from "@wterm/dom";
import type { TerminalThemeColors } from "@wterm/core";
import type { TerminalAttentionEvent, TerminalExitEvent, TerminalOutputEvent } from "../../shared/terminal-ipc";
import { t } from "../i18n";
import { acquireGhosttyCore } from "../doriterm/ghostty-wasm/engine-pool";
import { KittyPngTranscoder } from "../doriterm/terminal/kitty-png";
import { OutputPacer } from "../doriterm/terminal/output-pacer";
import { ctrlChordFromHangulKey } from "../doriterm/terminal/hangul-keys";
import {
  cellText,
  cwdFromOsc7,
  findTerminalLinkAtCell,
  resolveTerminalFilePath,
  type CellText,
} from "../doriterm/terminal/file-links";
import {
  TERMINAL_OUTPUT_HIGH_WATER,
  TERMINAL_OUTPUT_LOW_WATER,
  createOutputGate,
} from "./terminal-flow";
import { TERMINAL_FONTS, optionMetaSequence, terminalKeyAction } from "./terminal-ghostty";
import { createCompositionAwareSender } from "./terminal-composition";
import { attachTerminalFileInput, bracketedPasteData } from "./terminal-paste";

const ghosttyWasmUrl = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;
const textEncoder = new TextEncoder();

/** Ghostty's default 16-color palette matching Peacock's `readTerminalTheme()`. */
const GHOSTTY_THEME_COLORS: TerminalThemeColors = {
  foreground: 0xffffff,
  background: 0x282c34,
  cursor: 0xffffff,
  palette: [
    0x1d1f21, 0xcc6666, 0xb5bd68, 0xf0c674, 0x81a2be, 0xb294bb, 0x8abeb7, 0xc5c8c6,
    0x666666, 0xd54e53, 0xb9ca4a, 0xe7c547, 0x7aa6da, 0xc397d8, 0x70c0b1, 0xeaeaea,
  ],
};

export interface GhosttyTerminalViewProps {
  cwd: string;
  active: boolean;
  hidden: boolean;
  session?: string;
  /** Opens a Cmd/Ctrl+clicked terminal URL in Peacock's embedded browser pane (Shift opens system browser). */
  onOpenUrl?: (url: string) => void;
  /** Opens a Cmd/Ctrl+clicked file path from terminal output in Peacock's read-only File Viewer. */
  onOpenFilePath?: (filePath: string) => void;
  /**
   * The notices to draw over the bottom of this terminal, as for the xterm view. Not optional: the
   * one that renders this passes it on, and leaving it out there would put the notices back under
   * the panels beside the terminal.
   */
  toasts: ReactNode;
}

type TerminalPhase = "starting" | "running" | "exited" | "disconnected" | "error";

let nextGhosttyToken = 100_000;

/** A row's text and the cell column each character sits in: a wide character is one character and two cells. */
function readRowCells(term: WTerm, row: number): CellText {
  const bridge = term.bridge;
  if (!bridge || row < 0 || row >= bridge.getRows()) return cellText([]);
  const cols = bridge.getCols();
  function* cells(): Generator<{ chars: string; width: number }> {
    for (let col = 0; col < cols; col += 1) {
      const cell = bridge!.getCell(row, col);
      yield {
        chars: cell.chars ?? (cell.char === 0 ? " " : String.fromCodePoint(cell.char)),
        width: cell.width ?? 1,
      };
    }
  }
  return cellText(cells());
}

function cellCoordsFromMouseEvent(host: HTMLElement, term: WTerm, event: MouseEvent): { row: number; col: number } | null {
  const grid = host.querySelector<HTMLElement>(".term-grid") ?? host;
  const rect = grid.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return null;
  const cellWidth = rect.width / term.cols;
  const cellHeight = rect.height / term.rows;
  const col = Math.floor((event.clientX - rect.left) / cellWidth);
  const row = Math.floor((event.clientY - rect.top) / cellHeight);
  if (col < 0 || col >= term.cols || row < 0 || row >= term.rows) return null;
  return { row, col };
}

/**
 * Ghostty v1.4.0 WebAssembly terminal renderer (`libghostty` via `@wterm/ghostty` + `@wterm/dom`),
 * upgraded with Doriterm's WASM engine pool (8 terminals per instance), Kitty PNG->RGBA transcoder,
 * frame-paced output with DEC 2026 synchronized-update paint holds, Hangul 2-set Ctrl chords,
 * OSC 7/52 handling, and Cmd/Ctrl+click URL/file link opening.
 */
export function GhosttyTerminalView({
  cwd,
  active,
  hidden,
  session,
  onOpenUrl,
  onOpenFilePath,
  toasts,
}: GhosttyTerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<WTerm | null>(null);
  const pacerRef = useRef<OutputPacer | null>(null);
  const activeRef = useRef(active);
  const hiddenRef = useRef(hidden);
  const liveCwdRef = useRef(cwd);
  const onOpenUrlRef = useRef(onOpenUrl);
  const onOpenFilePathRef = useRef(onOpenFilePath);
  const [phase, setPhase] = useState<TerminalPhase>("starting");
  const [detail, setDetail] = useState("");
  const [epoch, setEpoch] = useState(0);
  const restartRef = useRef(false);
  const [shellId, setShellId] = useState("");
  const [notice, setNotice] = useState("");
  const [attention, setAttention] = useState<TerminalAttentionEvent | null>(null);

  useEffect(() => {
    onOpenUrlRef.current = onOpenUrl;
    onOpenFilePathRef.current = onOpenFilePath;
  });

  useEffect(() => {
    liveCwdRef.current = cwd;
  }, [cwd]);

  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    void document.fonts.ready.then(() => {
      if (!activeRef.current) return;
      termRef.current?.fit();
      termRef.current?.focus();
    });
  }, [active]);

  useEffect(() => {
    hiddenRef.current = hidden;
    pacerRef.current?.setVisible(!hidden);
    if (!hidden && activeRef.current) {
      termRef.current?.fit();
    }
  }, [hidden]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const bridge = window.agentControlDesktop?.terminal;
    if (!host || !bridge) {
      setPhase("error");
      setDetail(t("터미널은 데스크톱 앱에서만 사용할 수 있습니다"));
      return;
    }

    setPhase("starting");
    setDetail("");
    setShellId("");
    setNotice("");
    const token = nextGhosttyToken++;
    const restart = restartRef.current;
    restartRef.current = false;
    let liveId: string | undefined;
    let disposed = false;
    let startRequested = false;
    let removeOutput = (): void => undefined;
    let removeExit = (): void => undefined;
    let removeAttention = (): void => undefined;
    let destroyWterm = (): void => undefined;
    let removeDomListeners = (): void => undefined;
    /** The shell runs on a remote machine, where a path from this computer means nothing. */
    let remote = false;

    const gate = createOutputGate({
      highWater: TERMINAL_OUTPUT_HIGH_WATER,
      lowWater: TERMINAL_OUTPUT_LOW_WATER,
      setPaused: (paused) => {
        if (liveId) bridge.setPaused(liveId, paused);
      },
    });

    const fontsLoaded = Promise.all(
      TERMINAL_FONTS.map(([font, sample]) => document.fonts.load(font, sample)),
    )
      .then(() => document.fonts.ready)
      .catch(() => document.fonts.ready);

    void (async () => {
      const [{ WTerm }, core] = await Promise.all([
        import("@wterm/dom"),
        acquireGhosttyCore(ghosttyWasmUrl, {
          scrollbackLines: 5000,
          foregroundColor: "#ffffff",
          backgroundColor: "#282c34",
        }),
        fontsLoaded,
      ]);
      if (disposed) {
        core.dispose();
        return;
      }

      const term = new WTerm(host, {
        core,
        renderer: "webgl",
        autoResize: true,
        scrollbackLines: 5000,
        onData: (data) => {
          if (liveId) bridge.write(liveId, data);
        },
        onBinary: (data) => {
          if (liveId) bridge.write(liveId, String.fromCharCode(...data));
        },
        onWorkingDirectory: (uri) => {
          const parsed = cwdFromOsc7(uri);
          if (parsed) liveCwdRef.current = parsed;
        },
        onClipboardWrite: (text) => {
          void navigator.clipboard?.writeText(text).catch(() => undefined);
        },
        onResize: (cols, rows) => {
          pacer.resized(cols);
          if (liveId) bridge.resize(liveId, cols, rows);
        },
      });
      await term.init();
      if (disposed) {
        term.destroy();
        return;
      }
      term.setThemeColors(GHOSTTY_THEME_COLORS);
      termRef.current = term;

      // Output pipeline: IPC -> OutputGate -> OutputPacer (16 KiB/frame + DEC 2026 hold)
      //                  -> KittyPngTranscoder (PNG f=100 -> RGBA f=32) -> WTerm.write
      const kittyPng = new KittyPngTranscoder((bytes) => {
        if (!disposed) term.write(bytes);
      });
      const pacer = new OutputPacer((bytes) => {
        if (!disposed) kittyPng.push(bytes);
      });
      pacer.holdSynchronized((held) => {
        if (!disposed) term.setRenderingPaused(held);
      });
      pacer.setVisible(!hiddenRef.current);
      pacer.setHidden(document.hidden);
      pacerRef.current = pacer;

      const onVisibilityChange = (): void => {
        pacer.setHidden(document.hidden);
      };
      document.addEventListener("visibilitychange", onVisibilityChange);

      // Capture-phase key handler for Peacock terminal shortcuts + Korean 2-set Ctrl chords
      const onKeyDown = (event: KeyboardEvent): void => {
        const hangulCtrl = ctrlChordFromHangulKey(event);
        if (hangulCtrl !== null) {
          event.preventDefault();
          event.stopPropagation();
          if (liveId) bridge.write(liveId, hangulCtrl);
          return;
        }
        const action = terminalKeyAction(event);
        if (!action) {
          // On a Mac, Option+B types "∫" and wterm would send ESC then that. Meta is ESC then the key's own character.
          const kittyKeys = (term.bridge?.kittyKeyboardFlags?.() ?? 0) !== 0;
          const meta = kittyKeys ? null : optionMetaSequence(event);
          if (meta === null) return;
          event.preventDefault();
          event.stopPropagation();
          if (liveId) bridge.write(liveId, meta);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (action.kind === "send") {
          keySender.send(action.data);
        } else if (action.kind === "clear") {
          // RIS / clear screen & scrollback
          term.write("\u001b[2J\u001b[3J\u001b[H");
        } else {
          void term.selectAll();
        }
      };

      // Cmd/Ctrl+click opens URLs in Peacock's embedded browser pane (Shift -> external browser)
      // and file paths in Peacock's read-only File Viewer pane.
      const onClick = (event: MouseEvent): void => {
        if (!(event.metaKey || event.ctrlKey)) return;
        const coords = cellCoordsFromMouseEvent(host, term, event);
        if (!coords) return;
        const match = findTerminalLinkAtCell(readRowCells(term, coords.row), coords.col);
        if (!match) return;
        event.preventDefault();
        event.stopPropagation();
        if (match.kind === "url") {
          if (!event.shiftKey && onOpenUrlRef.current) {
            onOpenUrlRef.current(match.text);
          } else {
            window.open(match.text, "_blank", "noopener,noreferrer");
          }
          return;
        }
        onOpenFilePathRef.current?.(resolveTerminalFilePath(match.text, liveCwdRef.current));
      };

      // Files dropped on the terminal and images pasted into it go in as paths, not to the chat composer.
      const removeFileInput = attachTerminalFileInput(host, {
        pathForFile: (file) => bridge.pathForFile(file),
        savePastedImage: (mimeType, data) => bridge.savePastedImage(mimeType, data),
        canPaste: () => liveId !== undefined && !remote,
        paste: (text) => {
          if (liveId) bridge.write(liveId, bracketedPasteData(text, term.bridge?.bracketedPaste() ?? false));
        },
        focus: () => term.focus(),
      });

      const keySender = createCompositionAwareSender(host, (data) => {
        if (!disposed && liveId) bridge.write(liveId, data);
      });
      host.addEventListener("keydown", onKeyDown, true);
      host.addEventListener("click", onClick);
      removeDomListeners = () => {
        keySender.dispose();
        removeFileInput();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        host.removeEventListener("keydown", onKeyDown, true);
        host.removeEventListener("click", onClick);
      };

      destroyWterm = () => {
        pacer.drop();
        kittyPng.reset();
        pacerRef.current = null;
        termRef.current = null;
        term.destroy();
      };

      try {
        startRequested = true;
        const started = await bridge.start({
          token,
          cwd,
          cols: term.cols || 80,
          rows: term.rows || 24,
          ...(session ? { session } : {}),
          ...(session && restart ? { restart: true } : {}),
        });
        if (disposed) return;
        liveId = started.id;
        remote = started.remote === true;
        setShellId(started.id);
        setNotice(started.notice ?? "");
        if (started.replay) {
          pacer.replay({
            srtt: () => undefined,
            hold: (held) => {
              if (!disposed) term.setRenderingPaused(held);
            },
          });
          pacer.push(textEncoder.encode(started.replay));
        }
        const accept = (event: { id: string }): boolean => event.id === started.id;
        removeOutput = bridge.onOutput((event: TerminalOutputEvent) => {
          if (!accept(event)) return;
          const bytes = textEncoder.encode(event.data);
          gate.push(bytes.byteLength);
          pacer.push(bytes, (consumed) => gate.ack(consumed));
        });
        removeExit = bridge.onExit((event: TerminalExitEvent) => {
          if (!accept(event)) return;
          pacer.streamClosed();
          if (event.disconnected) {
            setPhase("disconnected");
            setDetail("");
            return;
          }
          setPhase("exited");
          setDetail(String(event.exitCode));
        });
        removeAttention = bridge.onAttention
          ? bridge.onAttention((event: TerminalAttentionEvent) => {
              if (!accept(event)) return;
              setAttention(event.state === "idle" ? null : event);
            })
          : () => undefined;
        if (started.exitCode === undefined) {
          setPhase("running");
          setDetail("");
        } else {
          setPhase("exited");
          setDetail(String(started.exitCode));
        }
        if (activeRef.current) {
          term.fit();
          term.focus();
        }
      } catch (error) {
        if (disposed) return;
        setPhase("error");
        setDetail(error instanceof Error ? error.message : t("터미널을 열지 못했습니다"));
      }
    })().catch((error: unknown) => {
      if (disposed) return;
      setPhase("error");
      setDetail(error instanceof Error ? error.message : t("libghostty WASM 초기화에 실패했습니다"));
    });

    return () => {
      disposed = true;
      removeDomListeners();
      removeOutput();
      removeExit();
      removeAttention();
      gate.reset();
      destroyWterm();
      if (startRequested) void bridge.dispose(token).catch(() => undefined);
    };
  }, [cwd, epoch, session]);

  const status =
    phase === "starting"
      ? t("libghostty WASM 터미널 여는 중…")
      : phase === "disconnected"
        ? t("터미널 연결이 끊어졌습니다")
        : phase === "exited"
          ? t("터미널 종료")
          : phase === "error"
            ? detail || t("터미널을 열지 못했습니다")
            : "";

  return (
    <section
      className="terminal-pane terminal-pane--ghostty"
      hidden={hidden}
      data-terminal-phase={phase}
      data-terminal-id={shellId}
      data-terminal-renderer="ghostty-wasm"
      aria-label={t("터미널")}
    >
      {attention ? (
        <div className={`terminal-pane__attention terminal-pane__attention--${attention.state}`} role="status">
          <strong>
            {attention.state === "needs_you"
              ? "Needs you"
              : attention.state === "done"
                ? "Done"
                : "Working"}
          </strong>
          {attention.app && <span>{attention.app}</span>}
          {(attention.msg || attention.title) && <span>{attention.msg ?? attention.title}</span>}
        </div>
      ) : null}
      {notice ? (
        <p className="terminal-pane__notice" role="status">
          {notice}
        </p>
      ) : null}
      <div className="terminal-pane__host" ref={hostRef} />
      {status ? (
        <footer className="terminal-pane__bar">
          <span className="terminal-pane__cwd">
            {status}
            {phase === "exited" && detail ? ` (${detail})` : ""}
          </span>
          <button
            type="button"
            onClick={() => {
              restartRef.current = phase !== "disconnected";
              setEpoch((value) => value + 1);
            }}
          >
            {phase === "disconnected" ? t("다시 연결") : t("터미널 다시 시작")}
          </button>
        </footer>
      ) : null}
      {toasts}
    </section>
  );
}
