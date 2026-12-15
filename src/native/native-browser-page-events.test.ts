import { describe, expect, it } from "vitest";
import { PageEventSynthesizer } from "./native-browser-page-events";

const idle = { url: "https://example.com/", loading: false };

function names(events: Array<{ method: string }>): string[] {
  return events.map((event) => event.method);
}

describe("page event synthesizer", () => {
  it("emits nothing for the first idle state", () => {
    const synth = new PageEventSynthesizer(() => 1_000);
    expect(synth.update(idle)).toEqual([]);
  });

  it("emits the navigation sequence in order when a load starts and finishes", () => {
    const synth = new PageEventSynthesizer(() => 2_500);
    synth.update(idle);
    const started = synth.update({ url: "https://example.org/a", loading: true });
    expect(names(started)).toEqual(["Page.frameStartedLoading", "Page.frameNavigated"]);
    expect(started[1]?.params).toMatchObject({
      frame: { id: "main", url: "https://example.org/a", securityOrigin: "https://example.org" },
    });
    const finished = synth.update({ url: "https://example.org/a", loading: false });
    expect(names(finished)).toEqual([
      "Page.domContentEventFired",
      "Page.loadEventFired",
      "Page.frameStoppedLoading",
    ]);
    expect(finished[0]?.params).toEqual({ timestamp: 2.5 });
  });

  it("does not repeat frameNavigated for repeated loading states with the same url", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update(idle);
    synth.update({ url: "https://example.org/", loading: true });
    expect(synth.update({ url: "https://example.org/", loading: true })).toEqual([]);
  });

  it("reports a redirect as another frameNavigated inside the same load", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update(idle);
    synth.update({ url: "https://example.org/old", loading: true });
    const redirected = synth.update({ url: "https://example.org/new", loading: true });
    expect(names(redirected)).toEqual(["Page.frameNavigated"]);
    expect(redirected[0]?.params).toMatchObject({ frame: { url: "https://example.org/new" } });
  });

  it("emits frameNavigated again when the same url is reloaded", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update({ url: "https://example.org/", loading: true });
    synth.update({ url: "https://example.org/", loading: false });
    const reload = synth.update({ url: "https://example.org/", loading: true });
    expect(names(reload)).toEqual(["Page.frameStartedLoading", "Page.frameNavigated"]);
  });

  it("emits frameNavigated at completion when the url only settles after loading", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update(idle);
    synth.update({ url: "", loading: true });
    const finished = synth.update({ url: "https://example.org/final", loading: false });
    expect(names(finished)).toEqual([
      "Page.frameNavigated",
      "Page.domContentEventFired",
      "Page.loadEventFired",
      "Page.frameStoppedLoading",
    ]);
  });

  it("stops loading without load events when the page failed to load", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update(idle);
    synth.update({ url: "https://unreachable.test/", loading: true });
    const failed = synth.update({
      url: "https://unreachable.test/",
      loading: false,
      error: "Load failed: the page could not be reached",
    });
    expect(names(failed)).toEqual(["Page.frameStoppedLoading"]);
  });

  it("reports a url change without loading as a same-document navigation", () => {
    const synth = new PageEventSynthesizer(() => 0);
    synth.update(idle);
    const moved = synth.update({ url: "https://example.com/#section", loading: false });
    expect(moved).toEqual([
      {
        method: "Page.navigatedWithinDocument",
        params: { frameId: "main", url: "https://example.com/#section" },
      },
    ]);
    expect(synth.update({ url: "https://example.com/#section", loading: false })).toEqual([]);
  });

  it("uses an empty security origin for urls that have no origin", () => {
    const synth = new PageEventSynthesizer(() => 0);
    const events = synth.update({ url: "about:blank", loading: true });
    expect(events[1]?.params).toMatchObject({ frame: { securityOrigin: "" } });
  });
});
