import { useEffect, useState } from "react";
import type {
  BrowserHelpRequestView,
  BrowserPaneAgentControlEntry,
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
 * A window that loads (or reloads) after the states went out asks main where each grant stands.
 */
export interface BrowserHandoff {
  readonly paneId: string;
  readonly control: BrowserPaneControl;
  readonly request?: BrowserHelpRequestView;
}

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

/**
 * The handoff main reports when the window asks. Main answers after every state it sent before, so
 * the answer is the newest word. A pane the person is wanted in comes first.
 */
export function handoffFromControls(entries: readonly BrowserPaneAgentControlEntry[]): BrowserHandoff | undefined {
  const entry = entries.find(({ agentControl }) => agentControl.control !== "agent") ?? entries[0];
  if (!entry) return undefined;
  return {
    paneId: entry.id,
    control: entry.agentControl.control,
    ...(entry.agentControl.request ? { request: entry.agentControl.request } : {}),
  };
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

/**
 * Whether the bar still says how the last request ended: until the next request, until the person
 * takes the page again (`superseded`), or until they close the line.
 */
export function showsResult(
  control: BrowserPaneControl,
  request: BrowserHelpRequestView | undefined,
  dismissed: string | undefined,
): boolean {
  return control === "agent" && request?.state === "ended" && request.superseded !== true && request.id !== dismissed;
}

export interface BrowserHandoffState {
  readonly handoff: BrowserHandoff | undefined;
  /**
   * The request whose ending line the person closed. Kept here, not in the pane, so a pane closed
   * and opened again does not bring the line back.
   */
  readonly dismissedResult: string | undefined;
  readonly dismissResult: (requestId: string) => void;
}

export function useBrowserHandoff(bridge: BrowserPaneDesktopBridge | undefined): BrowserHandoffState {
  const [handoff, setHandoff] = useState<BrowserHandoff | undefined>(undefined);
  const [dismissedResult, setDismissedResult] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const stop = bridge.onState((state) => setHandoff((current) => nextHandoff(current, state)));
    void bridge
      .agentControls()
      .then((entries) => {
        if (active) setHandoff(handoffFromControls(entries));
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stop();
    };
  }, [bridge]);
  return { handoff, dismissedResult, dismissResult: setDismissedResult };
}
