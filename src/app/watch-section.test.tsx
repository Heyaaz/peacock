/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PullWatch,
  WatchDesktopBridge,
  WatchDigestCadence,
  WatchFinding,
  WatchState,
} from "../../shared/watch-ipc";
import { PullWatchButton, WatchInboxSection, WatchSettingsSection } from "./watch-section";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (offset: number) => new Date(T0 + offset).toISOString();

function watch(extra: Partial<PullWatch> = {}): PullWatch {
  return {
    id: "w1",
    repo: "acme/widgets",
    number: 12,
    title: "Add widget",
    url: "https://github.com/acme/widgets/pull/12",
    ci: true,
    reviews: true,
    delivery: "immediate",
    status: "active",
    mutes: [],
    notes: [],
    baselined: true,
    createdAt: at(0),
    lastCheckedAt: at(0),
    ...extra,
  };
}

function finding(id: string, extra: Partial<WatchFinding> = {}): WatchFinding {
  return {
    id,
    watchId: "w1",
    fingerprint: id,
    kind: "ci-failed",
    check: "build",
    url: "https://github.com/acme/widgets/actions/runs/1",
    createdAt: at(0),
    delivery: "immediate",
    ...extra,
  };
}

function fakeBridge(initial: WatchState) {
  let state = initial;
  const listeners = new Set<(next: WatchState) => void>();
  const push = (next: WatchState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  const bridge = {
    read: vi.fn(async () => state),
    create: vi.fn(async () => watch()),
    remove: vi.fn(async () => undefined),
    resume: vi.fn(async () => watch()),
    setOptions: vi.fn(async () => watch()),
    unmute: vi.fn(async () => watch()),
    setEnabled: vi.fn(async (enabled: boolean) => enabled),
    setDelivery: vi.fn(async () => watch()),
    setDigestCadence: vi.fn(async (cadence: WatchDigestCadence) => cadence),
    markSeen: vi.fn(async () => undefined),
    feedback: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    onChanged: (listener: (next: WatchState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } satisfies WatchDesktopBridge;
  return { bridge, push };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

async function render(element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.click();
  });
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

describe("WatchInboxSection", () => {
  it("shows findings and watches, and marks what was drawn in front as seen", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { bridge } = fakeBridge({
      enabled: true,
      digestCadence: "every-4h",
      watches: [watch({ status: "paused", pauseReason: "unseen", mutes: [{ kind: "reviewer", login: "bot" }], notes: ["늘 깨짐"] })],
      findings: [
        finding("f1", { createdAt: at(2000) }),
        finding("f2", { kind: "review", check: undefined, reviewer: "alice", reviewState: "approved", excerpt: "LGTM", seenAt: at(3000) }),
        finding("f3", { dismissedAt: at(1) }),
        finding("f4", { createdAt: at(1000), resolvedAt: at(1500), resolution: "passed" }),
      ],
    });
    const view = await render(createElement(WatchInboxSection, { bridge, now: T0 + 60_000 }));
    const section = view.querySelector('[data-section="found"]')!;
    expect(section.querySelector("header small")?.textContent).toBe("3");
    const titles = [...view.querySelectorAll(".watch-finding strong")].map((node) => node.textContent);
    expect(titles).toEqual(["CI 실패: build", "CI 실패: build", "alice님이 승인했습니다"]);
    expect(view.querySelector('.watch-finding[data-resolved="true"] .inbox-row__tag')?.textContent).toBe("통과로 해소됨");
    expect(view.querySelector(".watch-finding a")?.getAttribute("href")).toBe("https://github.com/acme/widgets/actions/runs/1");
    expect(view.querySelector(".watch-row__status")?.textContent).toBe("일시정지 · 확인하지 않은 항목이 5개 쌓였습니다");
    expect(view.textContent).toContain("무시: @bot");
    expect(view.textContent).toContain("늘 깨짐");
    expect(view.textContent).toContain("Peacock이 꺼져 있으면 감시하지 않습니다.");
    expect(bridge.markSeen).toHaveBeenCalledWith(["f1", "f4"]);

    await click(button(view, "다시 켜기"));
    expect(bridge.resume).toHaveBeenCalledWith("w1");
    await click(button(view, "무시 해제: @bot"));
    expect(bridge.unmute).toHaveBeenCalledWith("w1", { kind: "reviewer", login: "bot" });
    await click(button(view, "그만 보기"));
    expect(bridge.remove).toHaveBeenCalledWith("w1");
  });

  it("waits for the window to be in front before counting a finding as seen", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { bridge } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [watch()], findings: [finding("f1")] });
    await render(createElement(WatchInboxSection, { bridge, now: T0 }));
    expect(bridge.markSeen).not.toHaveBeenCalled();
  });

  it("takes a thumbs-down with reasons and a note, a thumbs-up, and putting away", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { bridge } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [watch()], findings: [finding("f1")] });
    const view = await render(createElement(WatchInboxSection, { bridge, now: T0 }));

    await click(button(view, "도움이 됐어요"));
    expect(bridge.feedback).toHaveBeenLastCalledWith({ findingId: "f1", verdict: "useful" });

    await click(button(view, "필요 없었어요"));
    const form = view.querySelector<HTMLFormElement>(".watch-feedback")!;
    expect([...form.querySelectorAll(".watch-chip")].map((chip) => chip.textContent)).toEqual([
      "이 체크는 무시",
      "이미 알고 있었음",
      "중요하지 않음",
    ]);
    await click(button(form, "이 체크는 무시"));
    expect(button(form, "이 체크는 무시").getAttribute("aria-pressed")).toBe("true");
    await type(form.querySelector("input")!, " 늘 깨지는 체크 ");
    await click(button(form, "보내기"));
    expect(bridge.feedback).toHaveBeenLastCalledWith({
      findingId: "f1",
      verdict: "not-useful",
      reasons: ["mute-check"],
      note: "늘 깨지는 체크",
    });
    expect(view.querySelector(".watch-feedback")).toBeNull();

    await click(button(view, "치우기"));
    expect(bridge.dismiss).toHaveBeenCalledWith("f1");
  });

  it("follows the main process's changes and stays away when there is nothing", async () => {
    const { bridge, push } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [], findings: [] });
    const view = await render(createElement(WatchInboxSection, { bridge, now: T0 }));
    expect(view.querySelector('[data-section="found"]')).toBeNull();
    await act(async () => push({ enabled: false, digestCadence: "every-4h", watches: [watch()], findings: [] }));
    expect(view.querySelector('[data-section="found"]')).not.toBeNull();
    expect(view.textContent).toContain("PR 지켜보기가 꺼져 있습니다.");
  });
});

describe("digests in the inbox", () => {
  it("folds each digest and the waiting findings into cards, and counts only unfolded rows as seen", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { bridge } = fakeBridge({
      enabled: true,
      digestCadence: "every-4h",
      nextDigestAt: at(4 * 60 * 60_000),
      watches: [watch({ delivery: "digest" })],
      findings: [
        finding("waiting", { createdAt: at(3000), delivery: "digest" }),
        finding("sent-a", { createdAt: at(2000), delivery: "digest", digestId: "d1", digestedAt: at(2500) }),
        finding("sent-b", { createdAt: at(1000), delivery: "digest", digestId: "d1", digestedAt: at(2500), check: "lint" }),
      ],
    });
    const view = await render(createElement(WatchInboxSection, { bridge, now: T0 + 60_000 }));
    const cards = [...view.querySelectorAll<HTMLElement>(".watch-digest")];
    expect(cards.map((card) => card.dataset.kind)).toEqual(["watch-waiting", "watch-digest"]);
    expect(cards[0].querySelector("strong")?.textContent).toBe("다음 묶음에 모으는 중 · 1개");
    expect(cards[1].querySelector("strong")?.textContent).toBe("묶음 · 2개");
    expect(cards[1].querySelector(".inbox-row__tag")?.textContent).toBe("새 항목 2개");
    expect(view.querySelectorAll(".watch-finding")).toHaveLength(0);
    expect(bridge.markSeen).not.toHaveBeenCalled();

    await click(cards[1].querySelector<HTMLButtonElement>(".watch-digest__toggle")!);
    expect(cards[1].querySelector(".watch-digest__toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect([...view.querySelectorAll(".watch-finding strong")].map((node) => node.textContent)).toEqual([
      "CI 실패: build",
      "CI 실패: lint",
    ]);
    expect(bridge.markSeen).toHaveBeenLastCalledWith(["sent-a", "sent-b"]);
  });

  it("changes how a watch reaches the person", async () => {
    const { bridge } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [watch()], findings: [] });
    const view = await render(createElement(WatchInboxSection, { bridge, now: T0 }));
    const trigger = view.querySelector<HTMLButtonElement>('.watch-row button[aria-label="알림 방식"]')!;
    expect(trigger.textContent).toContain("바로 알림");
    await click(trigger);
    await click(button(view, "묶음으로 알림"));
    expect(bridge.setDelivery).toHaveBeenCalledWith("w1", "digest");
  });
});

describe("PullWatchButton", () => {
  it("starts watching the pull request and then offers to stop", async () => {
    const { bridge, push } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [], findings: [] });
    const view = await render(
      createElement(PullWatchButton, { bridge, repo: "acme/widgets", number: 12, title: "Add widget", workspace: "/work/alpha" }),
    );
    await click(button(view, "지켜보기"));
    expect(bridge.create).toHaveBeenCalledWith({ repo: "acme/widgets", number: 12, title: "Add widget", workspace: "/work/alpha" });
    await act(async () => push({ enabled: true, digestCadence: "every-4h", watches: [watch()], findings: [] }));
    expect(view.querySelector(".repo-badge")?.textContent).toBe("지켜보는 중");
    await click(button(view, "그만 보기"));
    expect(bridge.remove).toHaveBeenCalledWith("w1");

    await act(async () => push({ enabled: true, digestCadence: "every-4h", watches: [watch({ status: "paused", pauseReason: "no-cli" })], findings: [] }));
    expect(view.querySelector(".repo-badge")?.textContent).toBe("감시 일시정지");
    await click(button(view, "다시 켜기"));
    expect(bridge.resume).toHaveBeenCalledWith("w1");

    // an ended watch of a reopened pull request is offered again
    await act(async () => push({ enabled: true, digestCadence: "every-4h", watches: [watch({ status: "ended", endReason: "closed" })], findings: [] }));
    expect(button(view, "지켜보기").disabled).toBe(false);
  });

  it("cannot start while the switch is off, and draws nothing without a bridge", async () => {
    const { bridge } = fakeBridge({ enabled: false, digestCadence: "every-4h", watches: [], findings: [] });
    const view = await render(createElement(PullWatchButton, { bridge, repo: "acme/widgets", number: 12, title: "" }));
    expect(button(view, "지켜보기").disabled).toBe(true);
    act(() => root?.unmount());
    host?.remove();
    const empty = await render(createElement(PullWatchButton, { bridge: undefined, repo: "acme/widgets", number: 12, title: "" }));
    expect(empty.textContent).toBe("");
  });
});

describe("WatchSettingsSection", () => {
  it("shows and flips the one switch", async () => {
    const { bridge } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [], findings: [] });
    const view = await render(createElement(WatchSettingsSection, { bridge }));
    const toggle = view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(toggle.checked).toBe(true);
    expect(view.textContent).toContain("앱이 꺼져 있으면 감시하지 않습니다.");
    await click(toggle);
    expect(bridge.setEnabled).toHaveBeenCalledWith(false);
  });

  it("picks the digest cadence", async () => {
    const { bridge } = fakeBridge({ enabled: true, digestCadence: "every-4h", watches: [], findings: [] });
    const view = await render(createElement(WatchSettingsSection, { bridge }));
    const trigger = view.querySelector<HTMLButtonElement>('button[aria-label="묶음 주기"]')!;
    expect(trigger.textContent).toContain("4시간마다");
    await click(trigger);
    await click(button(view, "하루 1번"));
    expect(bridge.setDigestCadence).toHaveBeenCalledWith("daily");
  });
});
