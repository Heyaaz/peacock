/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelUsageReport } from "../../shared/model-usage";
import { setLanguageMode } from "../i18n";
import { UsageFooter } from "./usage-footer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const REPORT: ModelUsageReport = {
  readAt: "2026-12-03T10:30:00.000Z",
  sources: [
    {
      id: "claude",
      label: "Claude",
      rowKind: "account",
      recordedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      rows: [
        {
          label: "someone@example.com",
          windows: [
            { kind: "five_hour", remainingPercent: 54, resetsAt: "2026-12-03T04:00:00.000Z" },
            { kind: "weekly", remainingPercent: 5, resetsAt: "2026-12-08T11:00:00.000Z" },
            { kind: "scoped", label: "Fable", remainingPercent: 74 },
          ],
        },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      rows: [
        {
          label: "Codex",
          windows: [
            { kind: "five_hour", remainingPercent: 78 },
            { kind: "weekly", remainingPercent: 32 },
          ],
        },
      ],
    },
    { id: "antigravity", label: "Antigravity", rows: [], note: "cli_missing" },
  ],
};

async function renderFooter(report: ModelUsageReport = REPORT) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(UsageFooter, { bridge: { read: async () => report } }));
  });
  return container;
}

describe("usage footer", () => {
  it("shows one row per provider with its tightest window", async () => {
    const container = await renderFooter();
    const rows = [...container.querySelectorAll(".usage-footer__row")].map((row) => ({
      name: row.querySelector(".usage-footer__name")?.textContent,
      stats: [...row.querySelectorAll(".usage-footer__stat")].map((stat) => stat.textContent),
    }));
    // both rolling windows, each at its tightest across the provider's accounts
    expect(rows).toEqual([
      { name: "Claude", stats: ["5시간 54%", "주간 5%"] },
      { name: "Codex", stats: ["5시간 78%", "주간 32%"] },
    ]);
    // a provider with no numbers keeps its place only in the breakdown
    expect(container.textContent).not.toContain("Antigravity");
  });

  it("leads with the account the CLI is signed in to, not the one closest to a limit", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "claude",
          label: "Claude",
          rowKind: "account",
          rows: [
            {
              label: "signed-in@example.com",
              active: true,
              windows: [
                { kind: "five_hour", remainingPercent: 98 },
                { kind: "weekly", remainingPercent: 5 },
              ],
            },
            {
              label: "other@example.com",
              windows: [
                { kind: "five_hour", remainingPercent: 3 },
                { kind: "weekly", remainingPercent: 2 },
              ],
            },
          ],
        },
      ],
    });
    const row = container.querySelector(".usage-footer__row")!;
    expect([...row.querySelectorAll(".usage-footer__stat")].map((stat) => stat.textContent)).toEqual([
      "5시간 98%",
      "주간 5%",
    ]);
    await act(async () => {
      row.closest(".usage-footer")!
        .querySelector(".usage-footer__head")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector(".usage-footer__line-name")?.textContent).toBe("signed-in@example.com사용 중");
  });

  it("keeps one account's windows together instead of mixing accounts", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "claude",
          label: "Claude",
          rowKind: "account",
          rows: [
            {
              label: "first@example.com",
              windows: [
                { kind: "five_hour", remainingPercent: 98 },
                { kind: "weekly", remainingPercent: 5 },
              ],
            },
            {
              label: "second@example.com",
              windows: [
                { kind: "five_hour", remainingPercent: 44 },
                { kind: "weekly", remainingPercent: 71 },
              ],
            },
          ],
        },
      ],
    });
    const row = container.querySelector(".usage-footer__row")!;
    // the account closest to a limit, with its own five-hour window beside it
    expect([...row.querySelectorAll(".usage-footer__stat")].map((stat) => stat.textContent)).toEqual([
      "5시간 98%",
      "주간 5%",
    ]);
    expect(row.querySelector(".usage-footer__more")?.textContent).toBe("+1");
    expect(row.getAttribute("title")).toContain("second@example.com");
  });

  it("gives each meter a provider keeps apart its own line", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "antigravity",
          label: "Antigravity",
          rows: [
            {
              label: "Gemini Models",
              windows: [
                { kind: "five_hour", remainingPercent: 97 },
                { kind: "weekly", remainingPercent: 97 },
              ],
            },
            {
              label: "Claude and GPT models",
              windows: [
                { kind: "five_hour", remainingPercent: 100 },
                { kind: "weekly", remainingPercent: 100 },
              ],
            },
          ],
        },
      ],
    });
    const rows = [...container.querySelectorAll(".usage-footer__row")].map((row) => ({
      name: row.querySelector(".usage-footer__name")?.textContent,
      stats: [...row.querySelectorAll(".usage-footer__stat")].map((stat) => stat.textContent),
      more: row.querySelector(".usage-footer__more")?.textContent,
    }));
    // the unused quota stays out of the rail; no "+1" speaks for it either
    expect(rows).toEqual([
      { name: "Gemini Models", stats: ["5시간 97%", "주간 97%"], more: undefined },
    ]);
    await act(async () => {
      container
        .querySelector(".usage-footer__head")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector(".usage-footer__detail")?.textContent).toContain(
      "Claude and GPT models",
    );
  });

  it("shows every account, account-level window and model limit behind the header", async () => {
    const container = await renderFooter();
    const head = container.querySelector(".usage-footer__head")!;
    await act(async () => {
      head.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const detail = container.querySelector(".usage-footer__detail")!;
    expect(detail.textContent).toContain("someone@example.com");
    expect(detail.textContent).toContain("5시간 54%");
    expect(detail.textContent).toContain("Fable 74%");
    expect(detail.textContent).toContain("12분 전 기록");
    expect(detail.textContent).toContain("agy를 찾지 못했습니다");
  });

  it("stays out of the rail when no provider has a number", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        { id: "claude", label: "Claude", rows: [], note: "no_local_record" },
        { id: "codex", label: "Codex", rows: [], note: "no_local_record" },
        { id: "antigravity", label: "Antigravity", rows: [], note: "cli_missing" },
      ],
    });
    expect(container.querySelector(".usage-footer")).toBeNull();
  });
});
