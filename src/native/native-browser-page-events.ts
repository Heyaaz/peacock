import type { BrowserPaneState } from "../../shared/mesh-ipc";

export const NATIVE_FRAME_ID = "main";
export const NATIVE_LOADER_ID = "native-pane";

export interface PageEvent {
  method: string;
  params: Record<string, unknown>;
}

function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

function frameOf(url: string): Record<string, unknown> {
  return {
    id: NATIVE_FRAME_ID,
    loaderId: NATIVE_LOADER_ID,
    url,
    domainAndRegistry: "",
    securityOrigin: originOf(url),
    mimeType: "text/html",
  };
}

export class PageEventSynthesizer {
  readonly #now: () => number;
  #loading = false;
  #url: string | undefined;
  #committed: string | undefined;

  constructor(now: () => number) {
    this.#now = now;
  }

  update(state: Pick<BrowserPaneState, "url" | "loading" | "error">): PageEvent[] {
    const events: PageEvent[] = [];
    const timestamp = this.#now() / 1000;
    const wasLoading = this.#loading;
    const previousUrl = this.#url;
    this.#loading = state.loading;
    this.#url = state.url;
    if (state.loading) {
      if (!wasLoading) {
        this.#committed = undefined;
        events.push({ method: "Page.frameStartedLoading", params: { frameId: NATIVE_FRAME_ID } });
      }
      if (state.url && state.url !== this.#committed) {
        this.#committed = state.url;
        events.push({ method: "Page.frameNavigated", params: { frame: frameOf(state.url), type: "Navigation" } });
      }
      return events;
    }
    if (wasLoading) {
      if (!state.error && state.url && state.url !== this.#committed) {
        this.#committed = state.url;
        events.push({ method: "Page.frameNavigated", params: { frame: frameOf(state.url), type: "Navigation" } });
      }
      if (!state.error) {
        events.push({ method: "Page.domContentEventFired", params: { timestamp } });
        events.push({ method: "Page.loadEventFired", params: { timestamp } });
      }
      events.push({ method: "Page.frameStoppedLoading", params: { frameId: NATIVE_FRAME_ID } });
      return events;
    }
    if (previousUrl !== undefined && state.url && state.url !== previousUrl) {
      this.#committed = state.url;
      events.push({
        method: "Page.navigatedWithinDocument",
        params: { frameId: NATIVE_FRAME_ID, url: state.url },
      });
    }
    return events;
  }
}
