import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RemoteAccessState } from "../../shared/remote-protocol";
import { remoteAddress, remoteReachable, shouldApplyRemoteResponse, writeClipboard } from "./remote-access";
import {
  ConnectionSwitch,
  RemoteAccessAlerts,
  RemoteAccessStatus,
  RemotePairingCodes,
  RemotePortField,
} from "./remote-access-panel";

/**
 * Each piece renders from its props, which is what lets these tests cover the states
 * a user actually sees — loading, disabled, enabled, error, paired — without an
 * Electron bridge or a DOM.
 */

function noop(): void {}

const ADDRESS = "https://mac.tailnet-abcd.ts.net";

function remoteState(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    enabled: false,
    running: false,
    port: 8791,
    tailscale: {
      installed: true,
      connected: true,
      serveEnabled: true,
      serveOrigin: ADDRESS,
      dnsName: "mac.tailnet-abcd.ts.net",
      version: "1.80.0",
    },
    devices: [],
    pairing: null,
    ...overrides,
  };
}

const markup = (element: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(element);

/** The opening tag of the button whose label is `label`, or an empty string. */
function buttonElement(html: string, label: string): string {
  const pattern = new RegExp(`<button[^>]*>(?:(?!</button>).)*?${label}`, "su");
  return html.match(pattern)?.[0] ?? "";
}

describe("ConnectionSwitch", () => {
  it("reports loading instead of inventing an off state", () => {
    const html = markup(
      createElement(ConnectionSwitch, { checked: false, loading: true, disabled: false, labelledBy: "h", onToggle: noop }),
    );
    const toggle = buttonElement(html, "불러오는 중");
    expect(toggle).toContain('role="switch"');
    expect(toggle).toContain('aria-checked="false"');
    expect(toggle).toContain("disabled");
  });

  it("reads as off or on, labelled by its heading, with a hook for the smoke", () => {
    const off = markup(
      createElement(ConnectionSwitch, { checked: false, disabled: false, labelledBy: "h", onToggle: noop, name: "remote-access" }),
    );
    expect(buttonElement(off, "꺼짐")).toContain('aria-labelledby="h"');
    expect(off).toContain('data-switch="remote-access"');
    const on = markup(createElement(ConnectionSwitch, { checked: true, disabled: false, labelledBy: "h", onToggle: noop }));
    const toggle = buttonElement(on, "켜짐");
    expect(toggle).toContain('aria-checked="true"');
    expect(toggle).not.toContain("disabled");
  });
});

describe("RemoteAccessAlerts", () => {
  it("shows the loading note while nothing has arrived", () => {
    const html = markup(createElement(RemoteAccessAlerts, { state: null, error: "" }));
    expect(html).toContain('role="status"');
    expect(html).toContain("원격 접속 상태를 불러오는 중입니다");
  });

  it("surfaces a failed state read as an alert and drops the loading note", () => {
    const html = markup(createElement(RemoteAccessAlerts, { state: null, error: "Tailscale 상태를 확인하지 못했습니다." }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Tailscale 상태를 확인하지 못했습니다.");
    expect(html).not.toContain("원격 접속 상태를 불러오는 중입니다");
  });

  it("surfaces the host's own error", () => {
    const html = markup(
      createElement(RemoteAccessAlerts, {
        state: remoteState({ enabled: true, error: "원격 웹 클라이언트가 아직 빌드되지 않았습니다." }),
        error: "",
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("원격 웹 클라이언트가 아직 빌드되지 않았습니다.");
  });
});

describe("RemoteAccessStatus", () => {
  it("says there is no address yet while access is off", () => {
    const html = markup(createElement(RemoteAccessStatus, { state: remoteState(), busy: false, onRefresh: noop }));
    expect(html).toContain("아직 접속 주소가 없습니다");
    expect(html).not.toContain("https://");
  });

  it("keeps the address to one field plus its link", () => {
    const html = markup(
      createElement(RemoteAccessStatus, {
        state: remoteState({ enabled: true, running: true, baseUrl: `${ADDRESS}/` }),
        busy: false,
        onRefresh: noop,
      }),
    );
    // The value and the open link, and nothing repeating it in a paragraph.
    expect(html.split(ADDRESS).length - 1).toBe(2);
    expect(html).toContain('href="https://mac.tailnet-abcd.ts.net"');
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain('aria-label="주소 복사"');
    expect(html).toContain('aria-label="주소 열기"');
    expect(html).toContain('aria-label="상태 다시 확인"');
    expect(html).toContain("같은 Tailscale 계정");
    expect(html).toContain("다른 계정·기기");
  });

  it("warns when access is on but no server is listening", () => {
    const html = markup(
      createElement(RemoteAccessStatus, { state: remoteState({ enabled: true, running: false }), busy: false, onRefresh: noop }),
    );
    expect(html).toContain("원격 접속이 켜져 있지만 서버가 실행되지 않았습니다.");
    expect(html).toContain('role="status"');
  });

  it("reports a missing Tailscale", () => {
    const html = markup(
      createElement(RemoteAccessStatus, {
        state: remoteState({ tailscale: { installed: false, connected: false, serveEnabled: false } }),
        busy: false,
        onRefresh: noop,
      }),
    );
    expect(html).toContain("Tailscale이 설치되어 있지 않습니다");
    expect(html).toContain("is-off");
  });
});

describe("RemotePairingCodes", () => {
  const codes = (state: RemoteAccessState, qr = "") =>
    markup(createElement(RemotePairingCodes, { state, busy: false, qr, onIssue: noop, onClear: noop }));

  it("cannot mint codes while the host is off", () => {
    const html = codes(remoteState());
    expect(buttonElement(html, "보기 전용 코드")).toContain("disabled");
    expect(buttonElement(html, "조작 가능 코드")).toContain("disabled");
  });

  it("renders a live code with its permission, expiry, and QR", () => {
    const html = codes(
      remoteState({
        enabled: true,
        running: true,
        baseUrl: `${ADDRESS}/`,
        pairing: {
          code: "ABCD2345",
          permission: "control",
          // Mid-minute on purpose: the label is a floor, so the assertion cannot
          // flip between "3분" and "4분" when the render lands on a boundary.
          expiresAt: new Date(Date.now() + 3 * 60_000 + 30_000).toISOString(),
        },
      }),
      '<svg data-qr="1"></svg>',
    );
    expect(buttonElement(html, "보기 전용 코드")).not.toContain("disabled");
    expect(html).toContain("ABCD2345");
    expect(html).toContain("조작 가능 · 3분 남음");
    expect(html).toContain('aria-label="연결 코드 복사"');
    expect(html).toContain('aria-label="연결 코드 취소"');
    expect(html).toContain('role="img"');
    expect(html).toContain('data-qr="1"');
  });

  it("shows an expired code as expired and withholds its QR", () => {
    const html = codes(
      remoteState({
        enabled: true,
        running: true,
        baseUrl: `${ADDRESS}/`,
        pairing: { code: "ABCD2345", permission: "view", expiresAt: new Date(Date.now() - 1_000).toISOString() },
      }),
      '<svg data-qr="1"></svg>',
    );
    expect(html).toContain("만료됨");
    expect(html).toContain("is-expired");
    expect(html).toContain("코드가 만료되었습니다");
    expect(html).not.toContain('data-qr="1"');
    expect(html).not.toContain('role="img"');
  });
});

describe("RemotePortField", () => {
  it("keeps the loopback port reachable, and an unchanged draft cannot be applied", () => {
    const html = markup(
      createElement(RemotePortField, { state: remoteState({ port: 8791 }), busy: false, portDraft: "8791", onEdit: noop, onApply: noop }),
    );
    expect(html).toContain('aria-label="원격 접속 포트"');
    expect(buttonElement(html, "적용")).toContain('disabled=""');
  });
});

describe("remote access helpers", () => {
  it("counts a phone as reachable only when access is on, serving, and on Tailscale", () => {
    expect(remoteReachable(null)).toBe(false);
    expect(remoteReachable(remoteState())).toBe(false);
    expect(remoteReachable(remoteState({ enabled: true, running: false }))).toBe(false);
    expect(remoteReachable(remoteState({ enabled: true, running: true }))).toBe(true);
    expect(
      remoteReachable(
        remoteState({ enabled: true, running: true, tailscale: { installed: true, connected: false, serveEnabled: false } }),
      ),
    ).toBe(false);
  });

  it("drops the trailing slash Serve publishes", () => {
    expect(remoteAddress(remoteState({ baseUrl: `${ADDRESS}/` }))).toBe(ADDRESS);
    expect(remoteAddress(null)).toBe("");
  });
});

describe("remote refresh response ownership", () => {
  it("rejects an older refresh after a newer mutation has started", () => {
    expect(shouldApplyRemoteResponse(4, 5)).toBe(false);
    expect(shouldApplyRemoteResponse(5, 5)).toBe(true);
  });
});

describe("writeClipboard", () => {
  it("refuses when the browser has no clipboard instead of faking a copy", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    try {
      await expect(writeClipboard("ABCD2345")).rejects.toThrow(
        "클립보드를 사용할 수 없습니다",
      );
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("writes through the clipboard when it is available", async () => {
    const written: string[] = [];
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          written.push(text);
        },
      },
      configurable: true,
    });
    try {
      await writeClipboard("ABCD2345");
      expect(written).toEqual(["ABCD2345"]);
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("reports a rejected write as a failure", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => Promise.reject(new Error("denied")) },
      configurable: true,
    });
    try {
      await expect(writeClipboard("ABCD2345")).rejects.toThrow(
        "복사하지 못했습니다",
      );
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });
});
