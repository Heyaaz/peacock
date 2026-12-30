/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ManagementDesktopBridge, ManagementSnapshot } from "../../shared/agent-contract";
import type { UsageReport, UsageReportGroupBy, UsageReportQuery } from "../../shared/usage-report";
import { buildUsageReport, emptyUsageTotals, type UsageDayRow } from "../../shared/usage-report-model";
import { setLanguageMode } from "../i18n";
import { UsageReportPanel } from "./usage-report";
import { compactNumber, exactNumber, moneyText, shareText } from "./usage-report-format";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hoisted = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => hoisted.invoke(...args),
}));

const mounted: { root: Root; host: HTMLElement }[] = [];

afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
  setLanguageMode("ko");
  hoisted.invoke.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const now = new Date(2026, 11, 11, 12, 0, 0);

function row(day: string, key: string, name: string, extra: Partial<UsageDayRow>): UsageDayRow {
  const base = { ...emptyUsageTotals(), day, key, name, requests: 1 };
  const merged = { ...base, ...extra };
  return {
    ...merged,
    totalTokens: merged.inputTokens + merged.cacheReadTokens + merged.cacheWriteTokens + merged.outputTokens,
  };
}

const NAMES: Record<UsageReportGroupBy, [string, string][]> = {
  model: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"].map((name): [string, string] => [`prov/${name}`, name]),
  project: ["a", "b", "c", "d", "e", "f", "g"].map((name): [string, string] => [`/Users/me/pro/${name}`, ""]),
  agent: [["default", ""], ["executor", ""], ["unknown", ""], ["critic", ""], ["planner", ""], ["architect", ""], ["x", ""]],
};

function rowsFor(groupBy: UsageReportGroupBy): UsageDayRow[] {
  return NAMES[groupBy].map(([key, name], index) =>
    row(index < 4 ? "2026-12-10" : "2026-12-11", key, name, {
      requests: 10 - index,
      failedRequests: index === 0 ? 3 : 0,
      inputTokens: 1000 * (7 - index),
      cacheReadTokens: 3000 * (7 - index),
      cacheWriteTokens: 0,
      outputTokens: 500 * (7 - index),
      cost: 1.5 * (7 - index),
    }),
  );
}

function reportFor(query: UsageReportQuery, rows = rowsFor(query.groupBy)): UsageReport {
  return { ...buildUsageReport(rows, query, now), stale: false };
}

const SNAPSHOT = {
  mcpServers: [],
  skills: [],
  plugins: [],
  refreshedAt: "2026-12-11T00:00:00Z",
  usage: {
    requests: 4,
    inputTokens: 1200,
    outputTokens: 300,
    cacheRate: 0.5,
    cost: 0.75,
    models: [{ model: "recent-model", provider: "prov", requests: 4, inputTokens: 1200, outputTokens: 300, cacheRate: 0.5, cost: 0.75 }],
  },
} as ManagementSnapshot;

function bridgeOf(answer: (query: UsageReportQuery) => UsageReport | Promise<UsageReport> = (query) => reportFor(query)) {
  const getUsageReport = vi.fn(async (_workspace: string, query: UsageReportQuery) => answer(query));
  const getSnapshot = vi.fn(async () => SNAPSHOT);
  return { bridge: { getUsageReport, getSnapshot } as unknown as ManagementDesktopBridge, getUsageReport, getSnapshot };
}

async function mount(bridge: ManagementDesktopBridge): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(UsageReportPanel, { bridge, workspace: "/work" }));
  });
  await act(async () => undefined);
  return host;
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("nothing to click");
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await act(async () => undefined);
}

async function choose(host: HTMLElement, label: string, option: string): Promise<void> {
  await click(host.querySelector(`button[aria-label="${label}"]`));
  const entry = [...host.querySelectorAll('[role="option"]')].find((candidate) => candidate.textContent?.includes(option));
  await click(entry);
}

const text = (host: HTMLElement, selector: string): string => host.querySelector(selector)?.textContent ?? "";

describe("usage report panel", () => {
  it("opens on the last 30 days by day and by model", async () => {
    const { bridge, getUsageReport } = bridgeOf();
    const host = await mount(bridge);
    expect(getUsageReport).toHaveBeenCalledTimes(1);
    expect(getUsageReport).toHaveBeenCalledWith("/work", { range: "30d", interval: "day", groupBy: "model" });
    expect(text(host, 'button[aria-label="기간"]')).toContain("최근 30일");
    expect(text(host, 'button[aria-label="묶는 기준"]')).toContain("모델별");
    const pressed = [...host.querySelectorAll(".usage-interval button")].map((button) => [button.textContent, button.getAttribute("aria-pressed")]);
    expect(pressed).toEqual([["일", "true"], ["주", "false"], ["월", "false"]]);
  });

  it("shows five tiles: total, input with its cache share, output, requests with failures, cost", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const report = reportFor({ range: "30d", interval: "day", groupBy: "model" });
    if (!report.available) throw new Error("fixture");
    const { totals } = report;
    const input = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;

    const tile = (id: string) => host.querySelector(`[data-tile="${id}"]`);
    expect(host.querySelectorAll(".usage-summary > span")).toHaveLength(5);
    expect(tile("total")?.querySelector("strong")?.textContent).toBe(compactNumber(totals.totalTokens));
    expect(tile("total")?.querySelector("strong")?.getAttribute("title")).toBe(exactNumber(totals.totalTokens));
    expect(tile("total")?.textContent).toContain("총 토큰");
    expect(tile("input")?.querySelector("strong")?.textContent).toBe(compactNumber(input));
    expect(tile("input")?.textContent).toContain("입력 토큰");
    expect(tile("input")?.textContent).toContain(`캐시에서 ${shareText(totals.cacheReadTokens, input)}`);
    expect(tile("output")?.querySelector("strong")?.textContent).toBe(compactNumber(totals.outputTokens));
    expect(tile("requests")?.querySelector("strong")?.textContent).toBe(exactNumber(totals.requests));
    expect(tile("requests")?.textContent).toContain("실패 3건");
    expect(tile("cost")?.querySelector("strong")?.textContent).toBe(moneyText(totals.cost));
    expect(moneyText(totals.cost)).toMatch(/^\$\d+\.\d{2}$/);
  });

  it("leaves failures out of the requests tile when there were none", async () => {
    const { bridge } = bridgeOf((query) => reportFor(query, [row("2026-12-10", "prov/m1", "m1", { failedRequests: 0, inputTokens: 5 })]));
    const host = await mount(bridge);
    expect(host.querySelector('[data-tile="requests"]')?.textContent).not.toContain("실패");
  });

  it("lists each group with its swatch, input, output, cost, total and share", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const report = reportFor({ range: "30d", interval: "day", groupBy: "model" });
    if (!report.available) throw new Error("fixture");
    const rows = [...host.querySelectorAll(".usage-group")];
    expect(rows).toHaveLength(7);
    expect(rows.map((entry) => entry.querySelector(".usage-group__name strong")?.textContent)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);

    const first = rows[0];
    const group = report.groups[0];
    if (!first || !group) throw new Error("fixture");
    const input = group.totals.inputTokens + group.totals.cacheReadTokens + group.totals.cacheWriteTokens;
    expect(first.querySelector(".usage-group__name small")?.textContent).toBe(
      `입력 ${compactNumber(input)} · 출력 ${compactNumber(group.totals.outputTokens)} · ${moneyText(group.totals.cost)}`,
    );
    expect(first.querySelector(".usage-group__total strong")?.textContent).toBe(compactNumber(group.totals.totalTokens));
    expect(first.querySelector(".usage-group__total strong")?.getAttribute("title")).toBe(`토큰 ${exactNumber(group.totals.totalTokens)}`);
    expect(first.querySelector(".usage-group__total small")?.textContent).toBe(shareText(group.totals.totalTokens, report.totals.totalTokens));
    expect(first.querySelector(".usage-group__name strong")?.getAttribute("title")).toBe("prov/m1");
  });

  it("colors the five largest groups the same in the chart and the rows, and the rest as other", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const swatches = [...host.querySelectorAll(".usage-group > .usage-swatch")].map((swatch) =>
      [...swatch.classList].find((name) => name.startsWith("usage-series")),
    );
    expect(swatches).toEqual(["usage-series-1", "usage-series-2", "usage-series-3", "usage-series-4", "usage-series-5", "usage-series-other", "usage-series-other"]);
    const legend = [...host.querySelectorAll(".usage-chart__legend li")];
    expect(legend.map((item) => item.textContent)).toEqual(["m1", "m2", "m3", "m4", "m5", "기타"]);
    expect(legend.map((item) => [...(item.querySelector("i")?.classList ?? [])].find((name) => name.startsWith("usage-series")))).toEqual(swatches.slice(0, 5).concat("usage-series-other"));
    for (const series of ["usage-series-1", "usage-series-5", "usage-series-other"])
      expect(host.querySelector(`.usage-bar__stack b.${series}`)).not.toBeNull();
  });

  it("draws one focusable bar per period with a label that says what it holds", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const bars = [...host.querySelectorAll(".usage-bar")];
    expect(bars).toHaveLength(30);
    expect(bars.every((bar) => bar.getAttribute("tabindex") === "0" && bar.getAttribute("role") === "img")).toBe(true);
    const busy = bars.find((bar) => bar.getAttribute("aria-label")?.includes("m1"));
    expect(busy?.getAttribute("aria-label")).toMatch(/토큰 [\d,]+/);
    expect(busy?.getAttribute("aria-label")).not.toContain("기타");
    const withRest = bars.find((bar) => bar.getAttribute("aria-label")?.includes("m5"));
    expect(withRest?.getAttribute("aria-label")).toContain("기타");
    const idle = bars[0];
    expect(idle?.getAttribute("aria-label")).toContain("사용 없음");
    expect(host.querySelectorAll(".usage-chart__axis span").length).toBeGreaterThanOrEqual(3);
  });

  it("shows the period's name and each group's tokens when a bar is focused, and hides them on blur", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const bars = [...host.querySelectorAll(".usage-bar")];
    const index = bars.findIndex((bar) => bar.getAttribute("aria-label")?.includes("m1"));
    const bar = bars[index];
    if (!bar) throw new Error("no bar with data");
    expect(host.querySelector(".usage-tooltip")).toBeNull();

    await act(async () => {
      bar.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const tooltip = host.querySelector(".usage-tooltip");
    expect(tooltip?.querySelector("strong")?.textContent).toContain("12월 10일");
    expect(tooltip?.textContent).toContain("m1");
    expect(tooltip?.textContent).toContain("합계");
    expect(tooltip?.querySelectorAll(".usage-tooltip__row")).toHaveLength(5);

    await act(async () => {
      bar.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(host.querySelector(".usage-tooltip")).toBeNull();

    await act(async () => {
      bar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(host.querySelector(".usage-tooltip")).not.toBeNull();
  });

  it("lists only ten rows until the rest are asked for", async () => {
    const many = Array.from({ length: 13 }, (_, index) => row("2026-12-10", `p/m${index}`, `m${index}`, { inputTokens: 100 - index }));
    const { bridge } = bridgeOf((query) => reportFor(query, many));
    const host = await mount(bridge);
    expect(host.querySelectorAll(".usage-group")).toHaveLength(10);
    const more = [...host.querySelectorAll(".usage-groups button")].find((button) => button.textContent?.includes("더 보기"));
    expect(more?.textContent).toBe("3개 더 보기");
    await click(more);
    expect(host.querySelectorAll(".usage-group")).toHaveLength(13);
  });

  it("groups by project with the whole path as the title, and by agent role with the roles worded", async () => {
    const { bridge, getUsageReport } = bridgeOf();
    const host = await mount(bridge);
    await choose(host, "묶는 기준", "프로젝트별");
    expect(getUsageReport).toHaveBeenLastCalledWith("/work", { range: "30d", interval: "day", groupBy: "project" });
    const project = host.querySelector(".usage-group__name strong");
    expect(project?.textContent).toBe("a");
    expect(project?.getAttribute("title")).toBe("/Users/me/pro/a");
    expect(text(host, ".usage-groups h3")).toBe("프로젝트별");

    await choose(host, "묶는 기준", "에이전트 역할별");
    const roles = [...host.querySelectorAll(".usage-group__name strong")].map((entry) => entry.textContent);
    expect(roles.slice(0, 3)).toEqual(["메인", "executor", "알 수 없음"]);
    expect(text(host, ".usage-groups h3")).toBe("에이전트 역할별");
  });

  it("follows the range with a default interval until one is chosen", async () => {
    const { bridge, getUsageReport } = bridgeOf();
    const host = await mount(bridge);
    const last = () => getUsageReport.mock.lastCall?.[1];
    const pressed = () => [...host.querySelectorAll(".usage-interval button")].find((button) => button.getAttribute("aria-pressed") === "true")?.textContent;

    await choose(host, "기간", "최근 90일");
    expect(last()).toEqual({ range: "90d", interval: "week", groupBy: "model" });
    expect(pressed()).toBe("주");

    await choose(host, "기간", "최근 12개월");
    expect(last()).toEqual({ range: "12m", interval: "month", groupBy: "model" });
    expect(pressed()).toBe("월");

    await click([...host.querySelectorAll(".usage-interval button")].find((button) => button.textContent === "일"));
    expect(last()).toEqual({ range: "12m", interval: "day", groupBy: "model" });

    await choose(host, "기간", "최근 7일");
    expect(last()).toEqual({ range: "7d", interval: "day", groupBy: "model" });
    await click([...host.querySelectorAll(".usage-interval button")].find((button) => button.textContent === "월"));
    await choose(host, "기간", "최근 90일");
    expect(last()).toEqual({ range: "90d", interval: "week", groupBy: "model" });
  });

  it("names the range and which time zone it follows", async () => {
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    const note = text(host, ".usage-report__note");
    expect(note).toContain("2026년 11월 12일");
    expect(note).toContain("2026년 12월 11일");
    expect(note).toContain("시간대");
  });

  it("says so when the period has no usage, and offers nothing to export", async () => {
    const { bridge } = bridgeOf((query) => reportFor(query, []));
    const host = await mount(bridge);
    expect(text(host, ".settings-empty")).toBe("이 기간에 GJC 사용 기록이 없습니다");
    expect(host.querySelector(".usage-summary")).toBeNull();
    expect(host.querySelector(".usage-chart")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>(".usage-report__export")?.disabled).toBe(true);
  });

  it("says when the log could not be brought up to date", async () => {
    const { bridge } = bridgeOf((query) => ({ ...reportFor(query), stale: true, syncError: "gjc not found" }) as UsageReport);
    const host = await mount(bridge);
    const notice = host.querySelector(".usage-report__notice");
    expect(notice?.textContent).toContain("최신으로 맞추지 못해");
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.getAttribute("title")).toBe("gjc not found");
    expect(host.querySelector(".usage-summary")).not.toBeNull();
  });

  it("falls back to the last 24 hours, labelled, with the reason, when the log is unavailable", async () => {
    const { bridge, getSnapshot } = bridgeOf(() => ({ available: false, reason: "schema", detail: "messages is missing cost_total" }));
    const host = await mount(bridge);
    expect(text(host, ".usage-report__notice")).toContain("형식이 이 앱이 아는 것과 달라");
    expect(host.querySelector(".usage-report__notice")?.getAttribute("title")).toBe("messages is missing cost_total");
    expect(getSnapshot).toHaveBeenCalledWith("/work");
    expect(host.querySelector('.usage-summary[aria-label="최근 24시간"]')).not.toBeNull();
    expect(text(host, ".management-list h3")).toContain("최근 24시간");
    expect(text(host, ".management-list")).toContain("recent-model");
    expect(host.querySelector(".usage-chart")).toBeNull();
  });

  it("explains a missing log too", async () => {
    const { bridge } = bridgeOf(() => ({ available: false, reason: "no-database" }));
    const host = await mount(bridge);
    expect(text(host, ".usage-report__notice")).toContain("사용 기록 파일이 아직 없습니다");
  });

  it("reports a failed load and asks again on retry", async () => {
    let fail = true;
    const { bridge, getUsageReport } = bridgeOf((query) => {
      if (fail) throw new Error("ipc failed");
      return reportFor(query);
    });
    const host = await mount(bridge);
    expect(text(host, ".diff-error")).toContain("사용량을 불러오지 못했습니다.");
    expect(text(host, ".diff-error")).toContain("ipc failed");
    expect(host.querySelector(".usage-summary")).toBeNull();

    fail = false;
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "다시 시도"));
    expect(getUsageReport).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".diff-error")).toBeNull();
    expect(host.querySelector(".usage-summary")).not.toBeNull();
  });

  it("shows loading until the first report arrives, then keeps it up, dimmed, while the next loads", async () => {
    let release: (report: UsageReport) => void = () => undefined;
    let pending = false;
    const { bridge } = bridgeOf((query) => {
      if (!pending) return reportFor(query);
      return new Promise<UsageReport>((resolve) => (release = resolve));
    });
    const host = await mount(bridge);
    expect(host.querySelector(".usage-summary")).not.toBeNull();
    pending = true;
    await choose(host, "기간", "최근 7일");
    expect(host.querySelector(".usage-report")?.classList.contains("is-loading")).toBe(true);
    expect(host.querySelector(".usage-summary")).not.toBeNull();
    await act(async () => release(reportFor({ range: "7d", interval: "day", groupBy: "model" })));
    expect(host.querySelector(".usage-report")?.classList.contains("is-loading")).toBe(false);
    expect(host.querySelectorAll(".usage-bar")).toHaveLength(7);
  });

  it("ignores a report that arrives after a newer request", async () => {
    const resolvers: ((report: UsageReport) => void)[] = [];
    const { bridge } = bridgeOf(() => new Promise<UsageReport>((resolve) => resolvers.push(resolve)));
    const host = await mount(bridge);
    await choose(host, "기간", "최근 7일");
    expect(resolvers).toHaveLength(2);
    await act(async () => resolvers[1]?.(reportFor({ range: "7d", interval: "day", groupBy: "model" })));
    await act(async () => resolvers[0]?.(reportFor({ range: "30d", interval: "day", groupBy: "model" })));
    expect(host.querySelectorAll(".usage-bar")).toHaveLength(7);
  });

  it("saves the report as a CSV with the requested columns", async () => {
    const saved: { blob: Blob; name: string }[] = [];
    const blobs = new Map<string, Blob>();
    let counter = 0;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const url = `blob:usage-${counter++}`;
      blobs.set(url, blob);
      return url;
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      const blob = blobs.get(this.href);
      if (blob) saved.push({ blob, name: this.download });
    });

    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    await click(host.querySelector(".usage-report__export"));
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("themis-usage-2026-11-12_2026-12-11-model-day.csv");
    const csv = await saved[0]!.blob.text();
    const lines = csv.replace(/^\uFEFF/u, "").trim().split("\r\n");
    expect(lines[0]).toBe("기간 시작,그룹,요청,입력 (캐시 제외),캐시 읽기,캐시 쓰기,출력,합계,비용");
    expect(lines).toHaveLength(1 + 4 + 3);
    expect(lines[1]).toBe("2026-12-10,m1,10,7000,21000,0,3500,31500,10.5");
    expect(csv.startsWith("\uFEFF")).toBe(true);
  });

  it("saves through the native dialog in the Mac app and shows only real failures", async () => {
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    vi.stubGlobal("agentControlDesktop", { nativeRuntime: true });
    hoisted.invoke.mockResolvedValue(false);
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    await click(host.querySelector(".usage-report__export"));
    expect(anchor).not.toHaveBeenCalled();
    expect(hoisted.invoke).toHaveBeenCalledExactlyOnceWith("native_save_csv", {
      name: "themis-usage-2026-11-12_2026-12-11-model-day.csv",
      content: expect.stringContaining("2026-12-10,m1,10,7000,21000,0,3500,31500,10.5"),
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();

    hoisted.invoke.mockRejectedValueOnce("Permission denied (os error 13)");
    await click(host.querySelector(".usage-report__export"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("CSV를 저장하지 못했습니다. Permission denied (os error 13)");

    hoisted.invoke.mockResolvedValue(true);
    await click(host.querySelector(".usage-report__export"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("is written in English when English is selected", async () => {
    setLanguageMode("en");
    const { bridge } = bridgeOf();
    const host = await mount(bridge);
    expect(text(host, 'button[aria-label="Range"]')).toContain("Last 30 days");
    expect(text(host, ".usage-summary")).toContain("Total tokens");
    expect(text(host, ".usage-summary")).toContain("from cache");
    expect(text(host, ".usage-report__export")).toContain("Export CSV");
    expect(text(host, ".usage-chart__legend")).toContain("Other");
  });
});
