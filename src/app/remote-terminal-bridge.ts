import type {
  RemoteTerminalBridge,
  RemoteTerminalConnection,
  RemoteTerminalViewEnd,
} from "../../shared/remote-protocol";
import type { TerminalExitEvent, TerminalOutputEvent, TerminalViewBridge } from "../../shared/terminal-ipc";
import { t } from "../i18n";
import { remoteTerminalEndMessage } from "./remote-terminal-problem";

/**
 * Another computer's terminal as the terminal view's bridge (mobile M4), so a phone draws it with the same
 * xterm view the desktop uses. Starting attaches (never makes a terminal, whatever a restart asks); the
 * view's size changes go nowhere, since the terminal's computer keeps its size; typing goes to the
 * connection, which sends it in order, once.
 */

export interface RemoteTerminalViewEvents {
  /** The view attached (again): what an earlier one said no longer holds. */
  onReady?(): void;
  /** An input got no answer: whether it ran is unknown. */
  onUncertain(): void;
  /**
   * A view that was showing ended, and why. One that never attached says so through the view's own error
   * instead, so it is not told twice.
   */
  onEnd(end: RemoteTerminalViewEnd): void;
}

export function remoteTerminalViewBridge(
  open: NonNullable<RemoteTerminalBridge["open"]>,
  sessionId: string,
  cwd: string,
  events: RemoteTerminalViewEvents,
): TerminalViewBridge {
  const outputs = new Set<(event: TerminalOutputEvent) => void>();
  const exits = new Set<(event: TerminalExitEvent) => void>();
  const views = new Map<number, { id: string; connection: RemoteTerminalConnection }>();
  let next = 1;
  return {
    start(request) {
      return new Promise((resolve, reject) => {
        const id = `remote-${next++}`;
        let ready = false;
        const connection = open(sessionId, {
          onReady: (grid) => {
            ready = true;
            events.onReady?.();
            resolve({ id, cwd, backend: "hc", remote: true, grid });
          },
          onOutput: (data) => {
            for (const listener of outputs) listener({ id, data });
          },
          onUncertain: () => events.onUncertain(),
          onEnd: (end) => {
            if (!ready) {
              reject(new Error(remoteTerminalEndMessage(end)));
              return;
            }
            events.onEnd(end);
            const exit: TerminalExitEvent =
              end.kind === "exited" ? { id, exitCode: end.exitCode } : { id, exitCode: 0, disconnected: true };
            for (const listener of exits) listener(exit);
          },
        });
        views.set(request.token, { id, connection });
      });
    },
    write(id, data) {
      for (const view of views.values()) if (view.id === id) view.connection.send(data);
    },
    // the terminal's computer keeps its size: nothing a phone's box does reaches it
    resize() {},
    setPaused() {},
    async dispose(token) {
      views.get(token)?.connection.close();
      views.delete(token);
    },
    onOutput(listener) {
      outputs.add(listener);
      return () => outputs.delete(listener);
    },
    onExit(listener) {
      exits.add(listener);
      return () => exits.delete(listener);
    },
    pathForFile: () => "",
    savePastedImage: async () => {
      throw new Error(t("휴대폰에서는 이미지를 터미널에 붙여 넣을 수 없습니다."));
    },
  };
}
