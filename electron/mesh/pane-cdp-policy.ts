/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/desktop/src/main/pane-cdp-policy.ts
 */


const EMULATED = new Set([
  "Browser.getVersion",
  "Target.setDiscoverTargets",
  "Target.getTargets",
  "Target.getTargetInfo",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.activateTarget",
  "Target.setAutoAttach",
  "Target.closeTarget",
  "Target.createTarget",
]);

export const PEACOCK_METHODS: ReadonlySet<string> = new Set(["Peacock.requestHelp", "Peacock.helpStatus"]);

export const PAGE_METHODS: ReadonlySet<string> = new Set([
  "DOM.describeNode",
  "DOM.enable",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getDocument",
  "DOM.querySelectorAll",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
  "Emulation.setFocusEmulationEnabled",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Inspector.enable",
  "Network.disable",
  "Network.enable",
  "Network.getResponseBody",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.screencastFrameAck",
  "Page.setWebLifecycleState",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Runtime.addBinding",
  "Runtime.callFunctionOn",
  "Runtime.disable",
  "Runtime.discardConsoleEntries",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.releaseObject",
  "Runtime.removeBinding",
  "Runtime.runIfWaitingForDebugger",
  "Target.setAutoAttach",
]);

export class CdpError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const notFound = (method: string): CdpError => new CdpError(-32601, `'${method}' wasn't found`);

export const HUMAN_CONTROL_CODE = -32010;

export const personHolds = (): CdpError =>
  new CdpError(
    HUMAN_CONTROL_CODE,
    "A person is controlling this browser pane. Wait for Peacock.controlChanged with control \"agent\" " +
      "(or poll Peacock.helpStatus), then attach again.",
  );

const webPage = (url: unknown): boolean => {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

export function routeOf(
  method: string,
  params: Record<string, unknown>,
  onPage: boolean,
): "emulate" | "forward" | CdpError {
  if (method.startsWith("Peacock.")) return PEACOCK_METHODS.has(method) ? "emulate" : notFound(method);
  if (!onPage) return EMULATED.has(method) ? "emulate" : notFound(method);
  if (method === "Page.close") return "emulate";
  if (!PAGE_METHODS.has(method)) return notFound(method);
  if (method === "Page.navigate" && !webPage(params["url"])) {
    return new CdpError(-32000, "A browser pane opens only http and https pages");
  }
  return "forward";
}
