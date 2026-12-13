import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
// wterm's stylesheet (its package exports it as `@wterm/dom/css` too, which TypeScript cannot resolve)
import "@wterm/dom/src/terminal.css";
import type { WTerm } from "@wterm/dom";
import {
  terminalDisplayColorReport,
  type TerminalAttentionEvent,
  type TerminalExitEvent,
  type TerminalOutputEvent,
  type TerminalViewBridge,
} from "../../shared/terminal-ipc";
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
import {
  adjustTerminalFontSize,
  resetTerminalFontSize,
  useResolvedTerminalTheme,
  useTerminalAppearance,
} from "./terminal-prefs";
import { TerminalSearchBar } from "./terminal-search-bar";
import { TerminalContextMenu, type TerminalContextMenuState } from "./terminal-context-menu";

const ghosttyWasmUrl = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;
const textEncoder = new TextEncoder();

export interface GhosttyTerminalViewProps {
  cwd: string;
  active: boolean;
  hidden: boolean;
  session?: string;
  /** Opens a Cmd/Ctrl+clicked terminal URL in Peacock's embedded browser pane (Shift opens system browser). */
  onOpenUrl?: (url: string) => void;
  /** Opens a Cmd/Ctrl+clicked file path from terminal output in Peacock's read-only File Viewer. */
  onOpenFilePath?: (filePath: string) => void;
  /** The notices to draw over the bottom of this terminal, inside it and so beside the panels next to it. */
  toasts?: ReactNode;
  /** Called if libghostty WASM / WebGL2 initialization fails so the host can fall back to xterm.js. */
  onFallbackToXterm?: () => void;
  isSplit?: boolean;
  onSplitHorizontal?: () => void;
  onSplitVertical?: () => void;
  onCloseSplit?: () => void;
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
 * OSC 7/52 handling, Cmd/Ctrl+click URL/file link opening, live theme/font customization,
 * built-in scrollback search (Cmd+F), and right-click context menu.
 */
export function GhosttyTerminalView({
  cwd,
  active,
  hidden,
  session,
  onOpenUrl,
  onOpenFilePath,
  toasts,
  onFallbackToXterm,
  isSplit,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
}: GhosttyTerminalViewProps) {
  const [appearance] = useTerminalAppearance();
  const resolvedTheme = useResolvedTerminalTheme(appearance.themePreset);
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;

  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<WTerm | null>(null);
  const pacerRef = useRef<OutputPacer | null>(null);
  const liveIdRef = useRef<string | undefined>(undefined);
  const bridgeRef = useRef<TerminalViewBridge | undefined>(undefined);
  const backendRef = useRef<"hc" | "pty" | undefined>(undefined);
  const activeRef = useRef(active);
  const hiddenRef = useRef(hidden);
  const liveCwdRef = useRef(cwd);
  const onOpenUrlRef = useRef(onOpenUrl);
  const onOpenFilePathRef = useRef(onOpenFilePath);
  const onFallbackRef = useRef(onFallbackToXterm);
  const [phase, setPhase] = useState<TerminalPhase>("starting");
  const [detail, setDetail] = useState("");
  const [epoch, setEpoch] = useState(0);
  const restartRef = useRef(false);
  const [shellId, setShellId] = useState("");
  const [notice, setNotice] = useState("");
  const [attention, setAttention] = useState<TerminalAttentionEvent | null>(null);

  // Built-in WTerm search state (Cmd+F)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchCount, setSearchCount] = useState(0);
  const [searchActiveIndex, setSearchActiveIndex] = useState(-1);
  const [searchLimited, setSearchLimited] = useState(false);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState | null>(null);

  useEffect(() => {
    onOpenUrlRef.current = onOpenUrl;
    onOpenFilePathRef.current = onOpenFilePath;
    onFallbackRef.current = onFallbackToXterm;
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

  // Run WTerm native search when query or case sensitivity changes
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (!searchOpen || !searchQuery) {
      term.clearSearch();
      setSearchCount(0);
      setSearchActiveIndex(-1);
      setSearchLimited(false);
      return;
    }
    term.search(searchQuery, { caseSensitive: searchCaseSensitive });
  }, [searchOpen, searchQuery, searchCaseSensitive]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    termRef.current?.clearSearch();
    termRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const bridge = window.agentControlDesktop?.terminal;
    bridgeRef.current = bridge;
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
    liveIdRef.current = undefined;
    backendRef.current = undefined;
    let replaying = false;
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
      const initialTheme = resolvedThemeRef.current;
      const [{ WTerm }, core] = await Promise.all([
        import("@wterm/dom"),
        acquireGhosttyCore(ghosttyWasmUrl, {
          scrollbackLines: 5000,
          foregroundColor: initialTheme.foreground,
          backgroundColor: initialTheme.background,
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
          if (liveId && !replaying) bridge.write(liveId, data);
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
      term.setThemeColors(resolvedThemeRef.current.ghostty);
      term.onSearchChange = (state) => {
        if (disposed) return;
        setSearchCount(state.count);
        setSearchActiveIndex(state.activeIndex);
        setSearchLimited(state.limited);
      };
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
        } else if (action.kind === "selectAll") {
          void term.selectAll();
        } else if (action.kind === "find") {
          setSearchOpen(true);
        } else if (action.kind === "zoomIn") {
          adjustTerminalFontSize(1);
        } else if (action.kind === "zoomOut") {
          adjustTerminalFontSize(-1);
        } else if (action.kind === "zoomReset") {
          resetTerminalFontSize();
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
          colorScheme: resolvedThemeRef.current.isLight ? "light" : "dark",
          ...(session ? { session } : {}),
          ...(session && restart ? { restart: true } : {}),
        });
        if (disposed) return;
        liveId = started.id;
        liveIdRef.current = started.id;
        backendRef.current = started.backend;
        remote = started.remote === true;
        setShellId(started.id);
        setNotice(started.notice ?? "");
        if (started.replay) {
          replaying = true;
          pacer.replay({
            srtt: () => undefined,
            hold: (held) => {
              if (!disposed) term.setRenderingPaused(held);
            },
          });
          pacer.push(textEncoder.encode(started.replay));
          pacer.inOrder(() => {
            replaying = false;
          });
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
      if (onFallbackRef.current) {
        onFallbackRef.current();
        return;
      }
      setPhase("error");
      setDetail(error instanceof Error ? error.message : t("libghostty WASM 초기화에 실패했습니다"));
    });

    return () => {
      disposed = true;
      liveIdRef.current = undefined;
      bridgeRef.current = undefined;
      backendRef.current = undefined;
      removeDomListeners();
      removeOutput();
      removeExit();
      removeAttention();
      gate.reset();
      destroyWterm();
      if (startRequested) void bridge.dispose(token).catch(() => undefined);
    };
  }, [cwd, epoch, session]);

  // Apply theme, font size, line height, and padding live without restarting the shell
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.setThemeColors(resolvedTheme.ghostty);
    const frame = requestAnimationFrame(() => term.fit());
    return () => cancelAnimationFrame(frame);
  }, [appearance.fontSize, appearance.lineHeight, appearance.padding, resolvedTheme]);

  // Keep herdr-core's display facts (OSC 10/11/12) in sync when the theme changes without a focus cycle
  useEffect(() => {
    const id = liveIdRef.current;
    if (!id || backendRef.current !== "hc") return;
    const report = terminalDisplayColorReport({
      foreground: resolvedTheme.foreground,
      background: resolvedTheme.background,
      cursor: resolvedTheme.xterm.cursor,
    });
    if (report) bridgeRef.current?.write(id, report);
  }, [resolvedTheme]);

  const handleCopy = useCallback(() => {
    const selected = termRef.current?.getSelectionText() || window.getSelection()?.toString() || "";
    if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
    termRef.current?.focus();
  }, []);

  const handlePaste = useCallback(() => {
    const bridge = window.agentControlDesktop?.terminal;
    const id = liveIdRef.current;
    if (!bridge || !id) return;
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (!text) return;
        const bracketed = termRef.current?.bridge?.bracketedPaste() ?? false;
        bridge.write(id, bracketedPasteData(text, bracketed));
        termRef.current?.focus();
      })
      .catch(() => undefined);
  }, []);

  const handleSelectAll = useCallback(() => {
    void termRef.current?.selectAll();
    termRef.current?.focus();
  }, []);

  const handleClear = useCallback(() => {
    termRef.current?.write("\u001b[2J\u001b[3J\u001b[H");
    termRef.current?.focus();
  }, []);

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

  const paneStyle = {
    "--terminal-bg": resolvedTheme.background,
    "--terminal-fg": resolvedTheme.foreground,
    "--terminal-padding": `${appearance.padding}px`,
    "--term-font-size": `${appearance.fontSize}px`,
    "--term-line-height": String(appearance.lineHeight),
  } as CSSProperties;

  return (
    <section
      className="terminal-pane terminal-pane--ghostty"
      style={paneStyle}
      hidden={hidden}
      data-terminal-phase={phase}
      data-terminal-id={shellId}
      data-terminal-renderer="ghostty-wasm"
      data-terminal-theme={resolvedTheme.id}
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
      {searchOpen && (
        <TerminalSearchBar
          query={searchQuery}
          caseSensitive={searchCaseSensitive}
          matchCount={searchCount}
          activeIndex={searchActiveIndex}
          limited={searchLimited}
          onQueryChange={setSearchQuery}
          onToggleCaseSensitive={() => setSearchCaseSensitive((v) => !v)}
          onNext={() => {
            termRef.current?.findNext();
          }}
          onPrevious={() => {
            termRef.current?.findPrevious();
          }}
          onClose={closeSearch}
        />
      )}
      <div
        className="terminal-pane__host"
        ref={hostRef}
        onContextMenu={(event) => {
          event.preventDefault();
          const hasSelection = Boolean(termRef.current?.getSelectionText() || window.getSelection()?.toString());
          setContextMenu({ x: event.clientX, y: event.clientY, hasSelection });
        }}
      />
      {contextMenu && (
        <TerminalContextMenu
          menu={contextMenu}
          isSplit={isSplit}
          onCopy={handleCopy}
          onPaste={handlePaste}
          onSelectAll={handleSelectAll}
          onFind={() => setSearchOpen(true)}
          onClear={handleClear}
          onSplitHorizontal={onSplitHorizontal}
          onSplitVertical={onSplitVertical}
          onCloseSplit={onCloseSplit}
          onClose={() => setContextMenu(null)}
        />
      )}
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
