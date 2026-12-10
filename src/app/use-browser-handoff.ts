import { useEffect, useState } from "react";
import type {
  BrowserHelpRequestView,
  BrowserPaneControl,
  BrowserPaneDesktopBridge,
  BrowserPaneState,
} from "../../shared/mesh-ipc";

/**
 * WHO DRIVES THE IN-APP BROWSER, FOLLOWED BY THE SHELL (#242).
 *
 * The browser pane is unmounted whenever it is closed or another session is shown, and an agent asks
 * for help whether or not the person is looking at it. So the shell follows the grant's handoff
 * itself, and says so outside the pane (`handoffBanner`) when the pane is not on screen; and a pane
 * the agent waits on, or the person drives, is never closed for them (`handoffHoldsBrowser`).
 */
export interface BrowserHandoff {
  readonly paneId: string;
  readonly control: BrowserPaneControl;
  readonly request?: BrowserHelpRequestView;
}

/** How long the pane's bar keeps the line saying how a request ended. */
export const HANDOFF_RESULT_MS = 10_000;

function sameHandoff(a: BrowserHandoff, b: BrowserHandoff): boolean {
  return (
    a.paneId === b.paneId &&
    a.control === b.control &&
    a.request?.id === b.request?.id &&
    a.request?.state === b.request?.state &&
    a.request?.outcome === b.request?.outcome
  );
}

/**
 * The handoff after pane state `state`. Every load and title change sends a state, so one that
 * changes nothing here keeps the same object, and the shell does not draw again for it.
 */
export function nextHandoff(current: BrowserHandoff | undefined, state: BrowserPaneState): BrowserHandoff | undefined {
  const control = state.agentControl;
  if (!control) return current?.paneId === state.id ? undefined : current;
  const next: BrowserHandoff = {
    paneId: state.id,
    control: control.control,
    ...(control.request ? { request: control.request } : {}),
  };
  return current && sameHandoff(current, next) ? current : next;
}

/** What the app-wide banner says, when the pane is not on screen and the person is wanted there. */
export function handoffBanner(
  handoff: BrowserHandoff | undefined,
  paneShown: boolean,
): "help" | "human" | undefined {
  if (!handoff || paneShown) return undefined;
  if (handoff.control === "help_requested") return "help";
  if (handoff.control === "human_control") return "human";
  return undefined;
}

/** The agent waits on the person in the browser, or the person drives it: nothing closes it for them. */
export function handoffHoldsBrowser(handoff: BrowserHandoff | undefined): boolean {
  return handoff?.control === "help_requested" || handoff?.control === "human_control";
}

/** How long the line about an ended request stays, from `now`; 0 when it is gone or nothing ended. */
export function resultLeftMs(request: BrowserHelpRequestView | undefined, now: number): number {
  if (request?.outcome === undefined || request.endedAt === undefined) return 0;
  const ended = Date.parse(request.endedAt);
  if (!Number.isFinite(ended)) return 0;
  return Math.max(0, ended + HANDOFF_RESULT_MS - now);
}

export function useBrowserHandoff(bridge: BrowserPaneDesktopBridge | undefined): BrowserHandoff | undefined {
  const [handoff, setHandoff] = useState<BrowserHandoff | undefined>(undefined);
  useEffect(() => {
    if (!bridge) return;
    return bridge.onState((state) => setHandoff((current) => nextHandoff(current, state)));
  }, [bridge]);
  return handoff;
}
