import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ITheme, Terminal } from "@xterm/xterm";
import { t } from "../i18n";
import {
  terminalColorSchemeModeReply,
  terminalColorSchemeReport,
  terminalDisplayColorReport,
  type TerminalAttentionEvent,
  type TerminalColorScheme,
  type TerminalExitEvent,
  type TerminalOutputEvent,
  type TerminalViewBridge,
} from "../../shared/terminal-ipc";
import { useTerminalRenderer } from "./terminal-renderer-pref";
import {
  TERMINAL_THEME_PRESETS,
  adjustTerminalFontSize,
  resetTerminalFontSize,
  useResolvedTerminalTheme,
  useTerminalAppearance,
} from "./terminal-prefs";
import { TerminalSearchBar } from "./terminal-search-bar";
import { findTerminalMatches, stepSearchIndex, type TerminalSearchMatch } from "./terminal-search";
import { TerminalContextMenu, type TerminalContextMenuState } from "./terminal-context-menu";

const GhosttyTerminalViewLazy = lazy(() =>
  import("./ghostty-terminal-view").then((mod) => ({ default: mod.GhosttyTerminalView })),
);
import {
  TERMINAL_OUTPUT_HIGH_WATER,
  TERMINAL_OUTPUT_LOW_WATER,
  createOutputGate,
} from "./terminal-flow";
import { TERMINAL_FONTS, TERMINAL_OPTIONS, terminalKeyAction } from "./terminal-ghostty";
import { createCompositionAwareSender } from "./terminal-composition";
import { attachTerminalFileInput } from "./terminal-paste";
import { activateTerminalUrl } from "./terminal-links";
import {
  cellRange,
  cellTextOfRow,
  findFileLinks,
  resolveTerminalFilePath,
} from "../doriterm/terminal/file-links";

/**
 * xterm.js host for the desktop login shell.
 *
 * The fit and web-links addons, and refitting when the container changes,
 * follow the mounting approach in herdr-web-ui `src/components/PaneTerminal.tsx`.
 * Copyright (c) 2026 devswha, MIT License. See THIRD_PARTY_NOTICES.md.
 */

export interface TerminalViewProps {
  cwd: string;
  active: boolean;
  hidden: boolean;
  /**
   * A terminal session to show. Its shell keeps running when this view goes
   * away, and a view that comes back replays what it printed meanwhile.
   */
  session?: string;
  /** Opens a clicked terminal URL in Peacock's embedded browser pane (Shift opens system browser). */
  onOpenUrl?: (url: string) => void;
  /** Opens a Cmd/Ctrl+clicked file path from terminal output in Peacock's read-only File Viewer. */
  onOpenFilePath?: (filePath: string) => void;
  /** The notices to draw over the bottom of this terminal, inside it and so beside the panels next to it. */
  toasts?: ReactNode;
  /** Optional split controls surfaced in the terminal right-click context menu. */
  isSplit?: boolean;
  onSplitHorizontal?: () => void;
  onSplitVertical?: () => void;
  onCloseSplit?: () => void;
  /**
   * The bridge the view talks to instead of the desktop's (a phone's to another computer's terminal, mobile
   * M4). Such a view always uses xterm: the web build's CSP allows no WebAssembly, which ghostty needs.
   */
  bridge?: TerminalViewBridge;
}

/** The smallest font a fixed grid shrinks to before it scrolls sideways instead. */
const GRID_MIN_FONT_SIZE = 7;

type TerminalPhase = "starting" | "running" | "exited" | "disconnected" | "error";

let nextTerminalToken = 1;

export function TerminalView(props: TerminalViewProps) {
  const [renderer] = useTerminalRenderer();
  const [ghosttyFailed, setGhosttyFailed] = useState(false);

  useEffect(() => {
    if (renderer === "ghostty-wasm") setGhosttyFailed(false);
  }, [renderer]);

  if (props.bridge) return <XtermTerminalView {...props} />;
  if (renderer === "ghostty-wasm" && !ghosttyFailed) {
    return (
      <Suspense fallback={null}>
        <GhosttyTerminalViewLazy
          {...props}
          onFallbackToXterm={() => setGhosttyFailed(true)}
        />
      </Suspense>
    );
  }
  return <XtermTerminalView {...props} />;
}

function XtermTerminalView({
  cwd,
  active,
  hidden,
  session,
  onOpenUrl,
  onOpenFilePath,
  toasts,
  isSplit,
  onSplitHorizontal,
  onSplitVertical,
  onCloseSplit,
  bridge: bridgeProp,
}: TerminalViewProps) {
  const [appearance] = useTerminalAppearance();
  const resolvedTheme = useResolvedTerminalTheme(appearance.themePreset);
  const appearanceRef = useRef(appearance);
  const resolvedThemeRef = useRef(resolvedTheme);
  appearanceRef.current = appearance;
  resolvedThemeRef.current = resolvedTheme;
  const liveIdRef = useRef<string | undefined>(undefined);
  const bridgeRef = useRef<TerminalViewBridge | undefined>(undefined);
  const backendRef = useRef<"hc" | "pty" | undefined>(undefined);
  const passiveRef = useRef(false);
  const replayingRef = useRef(false);
  const colorSchemeReportingRef = useRef(false);
  const lastSchemeRef = useRef<TerminalColorScheme>(resolvedTheme.isLight ? "light" : "dark");
  const writeColorSchemeReport = useCallback(() => {
    const id = liveIdRef.current;
    if (!id || passiveRef.current || replayingRef.current) return;
    bridgeRef.current?.write(
      id,
      terminalColorSchemeReport(resolvedThemeRef.current.isLight ? "light" : "dark"),
    );
  }, []);

  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const onOpenUrlRef = useRef(onOpenUrl);
  const onOpenFilePathRef = useRef(onOpenFilePath);
  useEffect(() => {
    onOpenUrlRef.current = onOpenUrl;
    onOpenFilePathRef.current = onOpenFilePath;
  });
  const [phase, setPhase] = useState<TerminalPhase>("starting");
  const [detail, setDetail] = useState("");
  const [epoch, setEpoch] = useState(0);
  const restartRef = useRef(false);
  const [shellId, setShellId] = useState("");
  const [notice, setNotice] = useState("");
  const [attention, setAttention] = useState<TerminalAttentionEvent | null>(null);
  /** The terminal's computer fixes its size (a phone's view): drawn as is, never resized from here. */
  const [fixedGrid, setFixedGrid] = useState(false);

  // Search state (Cmd+F)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([]);
  const [searchActiveIndex, setSearchActiveIndex] = useState(-1);
  const [searchLimited, setSearchLimited] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<TerminalContextMenuState | null>(null);

  const selectMatch = useCallback((match: TerminalSearchMatch | undefined) => {
    const term = termRef.current;
    if (!term || !match) return;
    term.scrollToLine(Math.max(0, match.row - Math.floor(term.rows / 3)));
    term.select(match.col, match.row, match.length);
  }, []);

  const runSearch = useCallback(
    (query: string, caseSensitive: boolean, regex: boolean, jump = true) => {
      const term = termRef.current;
      if (!term || !query) {
        setSearchMatches([]);
        setSearchActiveIndex(-1);
        setSearchLimited(false);
        setSearchError(undefined);
        term?.clearSelection();
        return;
      }
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buffer.length; i += 1) {
        lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
      }
      const result = findTerminalMatches(lines, query, { caseSensitive, regex });
      setSearchMatches(result.matches);
      setSearchLimited(result.limited);
      setSearchError(result.error);
      if (result.matches.length === 0) {
        setSearchActiveIndex(-1);
        term.clearSelection();
        return;
      }
      // Start at the last (most recent) match near the bottom of scrollback
      const nextIndex = result.matches.length - 1;
      setSearchActiveIndex(nextIndex);
      if (jump) selectMatch(result.matches[nextIndex]);
    },
    [selectMatch],
  );

  useEffect(() => {
    if (!searchOpen) return;
    runSearch(searchQuery, searchCaseSensitive, searchRegex, true);
  }, [searchOpen, searchQuery, searchCaseSensitive, searchRegex, runSearch]);

  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (searchMatches.length === 0) return;
      const nextIndex = stepSearchIndex(searchActiveIndex, searchMatches.length, direction);
      setSearchActiveIndex(nextIndex);
      selectMatch(searchMatches[nextIndex]);
    },
    [searchActiveIndex, searchMatches, selectMatch],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchError(undefined);
    termRef.current?.clearSelection();
    termRef.current?.focus();
  }, []);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const bridge = bridgeProp ?? window.agentControlDesktop?.terminal;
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
    const token = nextTerminalToken++;
    const restart = restartRef.current;
    restartRef.current = false;
    let liveId: string | undefined;
    let disposed = false;
    let startRequested = false;
    let removeOutput = (): void => undefined;
    let removeExit = (): void => undefined;
    let removeAttention = (): void => undefined;
    let removeFileInput = (): void => undefined;
    let removeKeySender = (): void => undefined;
    /** The shell runs on a remote machine, where a path from this computer means nothing. */
    let remote = false;
    /** The size the terminal's computer gave it; set, this view never fits the terminal to its box. */
    let grid: { cols: number; rows: number } | undefined;
    let resizeObserver: ResizeObserver | undefined;
    const gate = createOutputGate({
      highWater: TERMINAL_OUTPUT_HIGH_WATER,
      lowWater: TERMINAL_OUTPUT_LOW_WATER,
      setPaused: (paused) => {
        if (liveId) bridge.setPaused(liveId, paused);
      },
    });

    let fitAddon: { fit(): void } | null = null;
    let fontsReady = document.fonts.status === "loaded";
    let fontsLoaded: Promise<FontFaceSet>;
    /** Draws a fixed grid in the box: the font shrinks to fit its width, down to a floor, then it scrolls. */
    const fitGrid = (): void => {
      const term = termRef.current;
      if (!term || !grid) return;
      const base = appearanceRef.current.fontSize;
      const current = term.options.fontSize ?? base;
      const width = host.querySelector<HTMLElement>(".xterm-screen")?.getBoundingClientRect().width ?? 0;
      const room = host.clientWidth - 2 * appearanceRef.current.padding;
      if (width <= 0 || room <= 0) return;
      // in proportion to the size the width was measured at, never above the person's own size
      const next = Math.max(GRID_MIN_FONT_SIZE, Math.min(base, Math.floor(((current * room) / width) * 10) / 10));
      if (next !== current) term.options.fontSize = next;
    };
    const applySize = (): void => {
      if (grid) {
        fitGrid();
        return;
      }
      const term = termRef.current;
      if (!term || !fitAddon || !activeRef.current || !fontsReady) return;
      if (host.clientWidth < 8 || host.clientHeight < 8) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      if (liveId) bridge.resize(liveId, term.cols, term.rows);
    };
    fontsLoaded = Promise.all(
      TERMINAL_FONTS.map(([font, sample]) => document.fonts.load(font, sample)),
    ).then(() => document.fonts.ready).then((loadedFonts) => {
      fontsReady = true;
      applySize();
      return loadedFonts;
    });
    fitRef.current = applySize;

    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      // The emulator sizes its cells from the font it can measure when it opens.
      await fontsLoaded;
      if (disposed) return;
      const currentAppearance = appearanceRef.current;
      const term = new Terminal({
        ...TERMINAL_OPTIONS,
        fontSize: currentAppearance.fontSize,
        lineHeight: currentAppearance.lineHeight,
        theme: resolvedThemeRef.current.xterm,
        // OSC 8 hyperlinks: xterm's own handler asks with a confirm() dialog on every plain click.
        linkHandler: {
          activate: (event, uri) => activateTerminalUrl(event, uri, onOpenUrlRef.current),
          allowNonHttpProtocols: false,
        },
      });
      const addon = new FitAddon();
      fitAddon = addon;
      term.loadAddon(addon);
      term.loadAddon(
        new WebLinksAddon((event, uri) => activateTerminalUrl(event, uri, onOpenUrlRef.current)),
      );
      term.registerLinkProvider({
        provideLinks(lineNumber, callback) {
          const line = term.buffer.active.getLine(lineNumber - 1);
          if (!line) {
            callback(undefined);
            return;
          }
          // a wide character (Hangul, CJK) is one character of text and two cells of the row
          const cells = cellTextOfRow(line);
          const links = findFileLinks(cells.text).map((match) => {
            const range = cellRange(cells, match.start, match.end);
            return {
              range: {
                start: { x: range.start + 1, y: lineNumber },
                end: { x: range.end, y: lineNumber },
              },
              text: match.text,
              activate: (event: MouseEvent, linkText: string) => {
                if (!(event.metaKey || event.ctrlKey)) return;
                onOpenFilePathRef.current?.(resolveTerminalFilePath(linkText, cwd));
              },
            };
          });
          callback(links.length > 0 ? links : undefined);
        },
      });
      term.open(host);
      // xterm.js has no mode 2031 support: answer DECRQM probes, track subscription,
      // and answer color-scheme queries so auto-themed CLIs follow Peacock like Ghostty.
      term.parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, (params) => {
        if (params[0] !== 2031) return false;
        const id = liveIdRef.current;
        if (id && !passiveRef.current && !replayingRef.current) {
          bridgeRef.current?.write(id, terminalColorSchemeModeReply(colorSchemeReportingRef.current));
        }
        return true;
      });
      term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
        if (params.includes(2031)) colorSchemeReportingRef.current = true;
        return false;
      });
      term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
        if (params.includes(2031)) colorSchemeReportingRef.current = false;
        return false;
      });
      term.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
        if (!params.includes(996)) return false;
        writeColorSchemeReport();
        return true;
      });
      term.onData((data) => {
        if (liveId) bridge.write(liveId, data);
      });
      const keySender = createCompositionAwareSender(host, (data) => {
        if (!disposed) term.input(data);
      });
      removeKeySender = () => keySender.dispose();
      term.attachCustomKeyEventHandler((event) => {
        const action = terminalKeyAction(event);
        if (!action) return true;
        if (event.type === "keydown") {
          event.preventDefault();
          if (action.kind === "send") keySender.send(action.data);
          else if (action.kind === "clear") term.clear();
          else if (action.kind === "selectAll") term.selectAll();
          else if (action.kind === "find") setSearchOpen(true);
          else if (action.kind === "zoomIn") adjustTerminalFontSize(1);
          else if (action.kind === "zoomOut") adjustTerminalFontSize(-1);
          else if (action.kind === "zoomReset") resetTerminalFontSize();
        }
        return false;
      });
      removeFileInput = attachTerminalFileInput(host, {
        pathForFile: (file) => bridge.pathForFile(file),
        savePastedImage: (mimeType, data) => bridge.savePastedImage(mimeType, data),
        canPaste: () => liveId !== undefined && !remote,
        paste: (text) => term.paste(text),
        focus: () => term.focus(),
      });
      termRef.current = term;
      resizeObserver = new ResizeObserver(() => applySize());
      resizeObserver.observe(host);
      applySize();
      try {
        startRequested = true;
        const started = await bridge.start({
          token,
          cwd,
          cols: term.cols,
          rows: term.rows,
          colorScheme: resolvedThemeRef.current.isLight ? "light" : "dark",
          ...(session ? { session } : {}),
          ...(session && restart ? { restart: true } : {}),
        });
        if (disposed) return;
        liveId = started.id;
        liveIdRef.current = started.id;
        backendRef.current = started.backend;
        passiveRef.current = Boolean(started.grid);
        remote = started.remote === true;
        if (started.grid) {
          grid = { cols: started.grid.cols, rows: started.grid.rows };
          term.resize(grid.cols, grid.rows);
          setFixedGrid(true);
          fitGrid();
          // the screen's new width may only be drawn on the next frame
          requestAnimationFrame(() => {
            if (!disposed) fitGrid();
          });
        }
        setShellId(started.id);
        setNotice(started.notice ?? "");
        if (started.replay) {
          replayingRef.current = true;
          term.write(started.replay, () => {
            replayingRef.current = false;
          });
        }
        const accept = (event: { id: string }): boolean => event.id === started.id;
        removeOutput = bridge.onOutput((event: TerminalOutputEvent) => {
          if (!accept(event)) return;
          gate.push(event.data.length);
          term.write(event.data, () => gate.ack(event.data.length));
        });
        removeExit = bridge.onExit((event: TerminalExitEvent) => {
          if (!accept(event)) return;
          // the shell may still run in herdr-core: attaching again finds it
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
          await fontsLoaded;
          if (!disposed && activeRef.current) {
            applySize();
            term.focus();
          }
        }
      } catch (error) {
        if (disposed) return;
        setPhase("error");
        setDetail(error instanceof Error ? error.message : t("터미널을 열지 못했습니다"));
      }
    })().catch((error: unknown) => {
      if (disposed) return;
      setPhase("error");
      setDetail(error instanceof Error ? error.message : t("터미널을 열지 못했습니다"));
    });

    return () => {
      disposed = true;
      liveIdRef.current = undefined;
      bridgeRef.current = undefined;
      backendRef.current = undefined;
      passiveRef.current = false;
      replayingRef.current = false;
      colorSchemeReportingRef.current = false;
      resizeObserver?.disconnect();
      removeOutput();
      removeExit();
      removeAttention();
      removeFileInput();
      removeKeySender();
      gate.reset();
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
      // A session's shell keeps running for the next view, and only needs to
      // hear about a view it was told about. The chat surface's shell ends here.
      if (!session || startRequested) void bridge.dispose(token);
    };
  }, [cwd, epoch, session, bridgeProp, writeColorSchemeReport]);

  // Apply appearance & theme changes live without recreating the PTY session
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = resolvedTheme.xterm;
    term.options.fontSize = appearance.fontSize;
    term.options.lineHeight = appearance.lineHeight;
    fitRef.current?.();
  }, [appearance.fontSize, appearance.lineHeight, appearance.padding, resolvedTheme]);

  useEffect(() => {
    const nextScheme: TerminalColorScheme = resolvedTheme.isLight ? "light" : "dark";
    const schemeChanged = nextScheme !== lastSchemeRef.current;
    lastSchemeRef.current = nextScheme;
    if (schemeChanged && colorSchemeReportingRef.current) writeColorSchemeReport();
    const id = liveIdRef.current;
    if (id && backendRef.current === "hc" && !passiveRef.current) {
      const report = terminalDisplayColorReport({
        foreground: resolvedTheme.foreground,
        background: resolvedTheme.background,
        cursor: resolvedTheme.xterm.cursor,
      });
      if (report) bridgeRef.current?.write(id, report);
    }
  }, [resolvedTheme, writeColorSchemeReport]);

  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    void document.fonts.ready.then(() => {
      if (!activeRef.current) return;
      fitRef.current?.();
      termRef.current?.focus();
    });
  }, [active]);

  const handleCopy = useCallback(() => {
    const selected = termRef.current?.getSelection();
    if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
    termRef.current?.focus();
  }, []);

  const handlePaste = useCallback(() => {
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (text) termRef.current?.paste(text);
        termRef.current?.focus();
      })
      .catch(() => undefined);
  }, []);

  const handleSelectAll = useCallback(() => {
    termRef.current?.selectAll();
    termRef.current?.focus();
  }, []);

  const handleClear = useCallback(() => {
    termRef.current?.clear();
    termRef.current?.focus();
  }, []);

  const status =
    phase === "error"
      ? detail || t("터미널을 열지 못했습니다")
      : phase === "exited"
        ? t("셸이 종료되었습니다")
        : phase === "disconnected"
          ? t("터미널 연결이 끊겼습니다")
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
      className={fixedGrid ? "terminal-pane terminal-pane--grid" : "terminal-pane"}
      style={paneStyle}
      hidden={hidden}
      data-terminal-state={phase}
      data-terminal-id={shellId || undefined}
      data-terminal-renderer="xterm"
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
          regex={searchRegex}
          supportsRegex
          matchCount={searchMatches.length}
          activeIndex={searchActiveIndex}
          limited={searchLimited}
          error={searchError}
          onQueryChange={setSearchQuery}
          onToggleCaseSensitive={() => setSearchCaseSensitive((v) => !v)}
          onToggleRegex={() => setSearchRegex((v) => !v)}
          onNext={() => stepSearch(1)}
          onPrevious={() => stepSearch(-1)}
          onClose={closeSearch}
        />
      )}
      <div
        className="terminal-pane__host"
        ref={hostRef}
        onContextMenu={(event) => {
          event.preventDefault();
          const hasSelection = Boolean(termRef.current?.hasSelection?.() || termRef.current?.getSelection());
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
          onFind={openSearch}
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
          {/* a view through another bridge (a phone's) only ever attaches: it has no shell to start again */}
          {bridgeProp && phase === "exited" ? null : (
            <button
              type="button"
              onClick={() => {
                // reconnecting attaches to the same shell; restarting ends it and starts a new one
                restartRef.current = phase !== "disconnected" && !bridgeProp;
                setEpoch((value) => value + 1);
              }}
            >
              {phase === "disconnected" || bridgeProp ? t("다시 연결") : t("터미널 다시 시작")}
            </button>
          )}
        </footer>
      ) : null}
      {toasts}
    </section>
  );
}

/** Ghostty's default colors. It draws a selection by swapping the foreground and background. */
export function readTerminalTheme(): ITheme {
  return { ...TERMINAL_THEME_PRESETS["ghostty-dark"].xterm };
}
