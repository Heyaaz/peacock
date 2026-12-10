import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TerminalAttentionEvent, TerminalExitEvent, TerminalOutputEvent } from "../../shared/terminal-ipc";
import { t } from "../i18n";
import {
  TERMINAL_OUTPUT_HIGH_WATER,
  TERMINAL_OUTPUT_LOW_WATER,
  createOutputGate,
} from "./terminal-flow";

const ghosttyWasmUrl = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

export interface GhosttyTerminalViewProps {
  cwd: string;
  active: boolean;
  hidden: boolean;
  session?: string;
}

type TerminalPhase = "starting" | "running" | "exited" | "disconnected" | "error";

let nextGhosttyToken = 100_000;

/**
 * Ghostty v1.4.0 WebAssembly terminal renderer (`libghostty` via `@wterm/ghostty` + `@wterm/dom`),
 * using Doriterm's patched `ghostty-vt.wasm` (OSC 7501 + Kitty graphics).
 */
export function GhosttyTerminalView({ cwd, active, hidden, session }: GhosttyTerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  const [phase, setPhase] = useState<TerminalPhase>("starting");
  const [detail, setDetail] = useState("");
  const [epoch, setEpoch] = useState(0);
  const restartRef = useRef(false);
  const [shellId, setShellId] = useState("");
  const [notice, setNotice] = useState("");
  const [attention, setAttention] = useState<TerminalAttentionEvent | null>(null);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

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

    const gate = createOutputGate({
      highWater: TERMINAL_OUTPUT_HIGH_WATER,
      lowWater: TERMINAL_OUTPUT_LOW_WATER,
      setPaused: (paused) => {
        if (liveId) bridge.setPaused(liveId, paused);
      },
    });

    void (async () => {
      const [{ WTerm }, { GhosttyCore }] = await Promise.all([
        import("@wterm/dom"),
        import("@wterm/ghostty"),
      ]);
      if (disposed) return;

      const core = await GhosttyCore.load({
        wasmPath: ghosttyWasmUrl,
        scrollbackLines: 5000,
        foregroundColor: "#ffffff",
        backgroundColor: "#282c34",
      });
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
        onResize: (cols, rows) => {
          if (liveId) bridge.resize(liveId, cols, rows);
        },
      });
      await term.init();
      if (disposed) {
        term.destroy();
        return;
      }
      destroyWterm = () => term.destroy();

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
        setShellId(started.id);
        setNotice(started.notice ?? "");
        if (started.replay) term.write(started.replay);
        const accept = (event: { id: string }): boolean => event.id === started.id;
        removeOutput = bridge.onOutput((event: TerminalOutputEvent) => {
          if (!accept(event)) return;
          gate.push(event.data.length);
          term.write(event.data);
          gate.ack(event.data.length);
        });
        removeExit = bridge.onExit((event: TerminalExitEvent) => {
          if (!accept(event)) return;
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
        if (activeRef.current) term.focus();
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
      removeOutput();
      removeExit();
      removeAttention();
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
    </section>
  );
}
