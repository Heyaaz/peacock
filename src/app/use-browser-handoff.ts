import { useEffect, useState } from "react";
import type {
  BrowserHelpRequestView,
  BrowserPaneAgentControlEntry,
  BrowserPaneControl,
  BrowserPaneDesktopBridge,
  BrowserPaneState,
} from "../../shared/mesh-ipc";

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

export function handoffFromControls(entries: readonly BrowserPaneAgentControlEntry[]): BrowserHandoff | undefined {
  const entry = entries.find(({ agentControl }) => agentControl.control !== "agent") ?? entries[0];
  if (!entry) return undefined;
  return {
    paneId: entry.id,
    control: entry.agentControl.control,
    ...(entry.agentControl.request ? { request: entry.agentControl.request } : {}),
  };
}

export function handoffBanner(
  handoff: BrowserHandoff | undefined,
  paneShown: boolean,
): "help" | "human" | undefined {
  if (!handoff || paneShown) return undefined;
  if (handoff.control === "help_requested") return "help";
  if (handoff.control === "human_control") return "human";
  return undefined;
}

export function handoffHoldsBrowser(handoff: BrowserHandoff | undefined): boolean {
  return handoff?.control === "help_requested" || handoff?.control === "human_control";
}

export function showsResult(
  control: BrowserPaneControl,
  request: BrowserHelpRequestView | undefined,
  dismissed: string | undefined,
): boolean {
  return control === "agent" && request?.state === "ended" && request.superseded !== true && request.id !== dismissed;
}

export interface BrowserHandoffState {
  readonly handoff: BrowserHandoff | undefined;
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
