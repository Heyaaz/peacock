/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshDesktopBridge, MeshState, RemoteMachineSummary } from "../../shared/mesh-ipc";
import type { RemoteAccessState } from "../../shared/remote-protocol";
import { setLanguageMode } from "../i18n";
import { DeviceConnectionsView, HowItConnects } from "./device-connections-tab";
import type { MeshConnections } from "./mesh-connections";
import { savedRelay } from "./relay-label";
import type { RemoteAccess } from "./remote-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setLanguageMode("ko");
  window.localStorage.removeItem("peacock.devices.howOpen");
});

const SECONDS_AGO = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();

function machine(overrides: Partial<RemoteMachineSummary> = {}): RemoteMachineSummary {
  return {
    id: "m1",
    hostId: "host-m1",
    name: "Home PC",
    fingerprint: "EEEE FFFF GGGG",
    relayUrl: "wss://relay.example",
    status: "connected",
    terminalCount: 1,
    lastConnectedAt: SECONDS_AGO(60),
    addedAt: SECONDS_AGO(86_400),
    ...overrides,
  };
}

/** No default relay and nothing saved: the state the host reports before anyone sets one up. */
function meshState(overrides: Partial<MeshState> = {}): MeshState {
  return {
    deviceName: "Studio Mac",
    defaultRelayUrl: "",
    machines: [],
    hostUplink: {
      enabled: false,
      status: "stopped",
      hostId: "host-self",
      fingerprint: "SELF AAAA BBBB",
      relayUrl: "",
      activeSessions: 0,
      activeDeviceIds: [],
      pairedDevices: [],
    },
    ledger: { founded: false, recordCount: 0, members: [], revoked: [] },
    ...overrides,
  };
}

function remoteState(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    enabled: true,
    running: true,
    port: 8791,
    baseUrl: "https://mac.tailnet.ts.net/",
    tailscale: { installed: true, connected: true, serveEnabled: true },
    devices: [],
    pairing: null,
    ...overrides,
  };
}

function fakeBridge(state: MeshState): MeshDesktopBridge {
  const answer = vi.fn(async () => state);
  return {
    getState: answer,
    pairByLink: answer,
    lookupCode: vi.fn(async () => ({ hostId: "host-x", fingerprint: "XXXX YYYY", relayUrl: "wss://relay.example" })),
    pairByCode: answer,
    connectMachine: answer,
    disconnectMachine: vi.fn(async () => state),
    renameMachine: answer,
    removeMachine: vi.fn(async () => state),
    listTerminals: vi.fn(async () => []),
    openRemoteTerminal: vi.fn(async () => ({ sessionId: "session-9", machineId: "m1" })),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    setHostUplink: answer,
    issueHostPairing: vi.fn(async () => state),
    clearHostPairing: answer,
    revokePairedDevice: vi.fn(async () => state),
    dismissRelayNotice: vi.fn(async () => state),
    foundMesh: vi.fn(async () => state),
    revokeMeshMember: vi.fn(async () => state),
    renameMeshMember: answer,
    leaveMesh: answer,
    exportMeshRecords: vi.fn(async () => "[]"),
    mergeMeshRecords: vi.fn(async () => ({ added: 0, state })),
    resolveBrowserUrl: vi.fn(),
  } as unknown as MeshDesktopBridge;
}

function fakeMesh(state: MeshState | null, overrides: Partial<MeshConnections> = {}): MeshConnections {
  const shown = state ?? meshState();
  return {
    bridge: fakeBridge(shown),
    state,
    busy: null,
    error: "",
    run: vi.fn(async (_label: string, action: () => Promise<MeshState | void>) => {
      await action();
      return true;
    }),
    refresh: vi.fn(async () => undefined),
    relayDraft: "",
    setRelayDraft: vi.fn(),
    relay: savedRelay(shown.hostUplink.relayUrl, shown.defaultRelayUrl),
    setAllowed: vi.fn(async () => true),
    saveRelay: vi.fn(async () => true),
    hostQr: "",
    relayNotice: false,
    closeRelayNotice: vi.fn(),
    ...overrides,
  };
}

function fakeRemote(state: RemoteAccessState | null): RemoteAccess {
  return {
    state,
    busy: null,
    error: "",
    qr: "",
    portDraft: String(state?.port ?? ""),
    actions: {
      toggle: vi.fn(async () => true),
      refresh: vi.fn(async () => true),
      editPort: vi.fn(),
      applyPort: vi.fn(async () => true),
      issueCode: vi.fn(async () => true),
      clearCode: vi.fn(async () => true),
      setDevicePermission: vi.fn(async () => true),
      revokeDevice: vi.fn(async () => true),
    },
  };
}

interface Mounted {
  host: HTMLDivElement;
  root: Root;
  render: (mesh: MeshConnections | null, remote: RemoteAccess | null) => Promise<void>;
  click: (selector: string) => Promise<void>;
  clickText: (text: string) => Promise<void>;
  unmount: () => void;
}

const onOpenSession = vi.fn();

async function mount(mesh: MeshConnections | null, remote: RemoteAccess | null): Promise<Mounted> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (nextMesh: MeshConnections | null, nextRemote: RemoteAccess | null) =>
    act(async () => root.render(createElement(DeviceConnectionsView, { mesh: nextMesh, remote: nextRemote, onOpenSession })));
  await render(mesh, remote);
  return {
    host,
    root,
    render,
    click: (selector) =>
      act(async () => {
        const target = host.querySelector<HTMLElement>(selector);
        if (!target) throw new Error(`nothing matches ${selector}`);
        target.click();
      }),
    clickText: (text) =>
      act(async () => {
        const target = [...host.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent?.includes(text));
        if (!target) throw new Error(`no button says ${text}`);
        target.click();
      }),
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("기기 연결 page", () => {
  it("says it needs the desktop app where there is no bridge", () => {
    const markup = renderToStaticMarkup(createElement(DeviceConnectionsView, { mesh: null, remote: null }));
    expect(markup).toContain("기기 연결은 데스크톱 앱에서만 설정할 수 있습니다.");
  });

  it("puts phones, relay devices and computers on one map under a one-line summary", () => {
    const state = meshState({
      machines: [machine()],
      hostUplink: {
        ...meshState().hostUplink,
        enabled: true,
        status: "connected",
        relayUrl: "wss://relay.example",
        pairedDevices: [{ id: "c1", name: "Work browser", fingerprint: "CCCC", pairedAt: SECONDS_AGO(3600) }],
      },
    });
    const remote = remoteState({
      devices: [{ id: "p1", name: "iPhone", permission: "control", createdAt: SECONDS_AGO(3600) }],
    });
    const markup = renderToStaticMarkup(
      createElement(DeviceConnectionsView, { mesh: fakeMesh(state), remote: fakeRemote(remote) }),
    );
    expect(markup).toContain("이 Mac에 접속하는 기기 2대 · 다른 컴퓨터 1대 (연결됨 1대)");
    expect(markup).toContain('data-node="phone:p1"');
    expect(markup).toContain('data-node="client:c1"');
    expect(markup).toContain('data-node="machine:m1"');
    expect(markup).toContain("기기를 누르면 상태와 할 수 있는 일이 열립니다.");
    // The developer words are gone from the page.
    for (const word of ["E2EE", "페어링", "핑거프린트", "Fingerprint", "herdr-core", "CPace", "doriface://", "Uplink"])
      expect(markup).not.toContain(word);
    // The signed list waits, folded, under 고급.
    expect(markup).toMatch(/<details class="device-advanced">/u);
    expect(markup).toContain("고급 › 기기 신뢰 목록");
  });

  it("opens a computer's detail, keeps its identifiers behind 자세히, and acts on it", async () => {
    const mesh = fakeMesh(meshState({ machines: [machine()] }));
    const page = await mount(mesh, fakeRemote(remoteState()));
    try {
      await page.click('[data-node="machine:m1"]');
      const detail = page.host.querySelector(".device-detail")!;
      expect(detail.getAttribute("data-detail")).toBe("machine");
      expect(detail.textContent).toContain("보안 확인 코드");
      expect(detail.textContent).toContain("EEEE FFFF GGGG");
      const more = detail.querySelector<HTMLDetailsElement>("details.device-detail__more")!;
      expect(more.open).toBe(false);
      expect(more.textContent).toContain("host-m1");
      await page.clickText("연결 끊기");
      expect(mesh.run).toHaveBeenCalledWith("disc:m1", expect.any(Function));
      expect(mesh.bridge.disconnectMachine).toHaveBeenCalledWith("m1");
      await page.clickText("터미널 열기");
      expect(mesh.bridge.openRemoteTerminal).toHaveBeenCalledWith({ machineId: "m1" });
      expect(onOpenSession).toHaveBeenCalledWith("session-9");
      await page.clickText("삭제");
      expect(mesh.bridge.removeMachine).toHaveBeenCalledWith("m1");
      // Pressing the node again closes its detail.
      await page.click('[data-node="machine:m1"]');
      expect(page.host.querySelector(".device-detail")).toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("lets a phone's access be revoked from its detail", async () => {
    const remote = fakeRemote(
      remoteState({ devices: [{ id: "p1", name: "iPhone", permission: "view", createdAt: SECONDS_AGO(60) }] }),
    );
    const page = await mount(fakeMesh(meshState()), remote);
    try {
      await page.click('[data-node="phone:p1"]');
      expect(page.host.querySelector('[aria-label="iPhone 권한"]')).not.toBeNull();
      await page.click('[aria-label="iPhone 접근 해제"]');
      expect(remote.actions.revokeDevice).toHaveBeenCalledWith("p1");
      expect(page.host.querySelector('[aria-label="iPhone 권한"]')).toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("keeps a phone's detail open when the host refuses to revoke it", async () => {
    const remote = fakeRemote(
      remoteState({ devices: [{ id: "p1", name: "iPhone", permission: "view", createdAt: SECONDS_AGO(60) }] }),
    );
    vi.mocked(remote.actions.revokeDevice).mockResolvedValueOnce(false);
    const page = await mount(fakeMesh(meshState()), remote);
    try {
      await page.click('[data-node="phone:p1"]');
      await page.click('[aria-label="iPhone 접근 해제"]');
      expect(remote.actions.revokeDevice).toHaveBeenCalledWith("p1");
      expect(page.host.querySelector('[aria-label="iPhone 권한"]')).not.toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("shows this Mac's security code when the hub is pressed", async () => {
    const page = await mount(fakeMesh(meshState()), fakeRemote(remoteState()));
    try {
      await page.click('[data-node="self"]');
      const detail = page.host.querySelector(".device-detail")!;
      expect(detail.getAttribute("data-detail")).toBe("self");
      expect(detail.textContent).toContain("SELF AAAA BBBB");
      expect(detail.textContent).toContain("원격 접속 (Tailscale)");
    } finally {
      page.unmount();
    }
  });
});

describe("+ 기기 추가", () => {
  it("asks which kind first, then shows the phone's two steps", async () => {
    const remote = fakeRemote(remoteState({ enabled: false, running: false }));
    const page = await mount(fakeMesh(meshState()), remote);
    try {
      await page.click('[data-add-device="choose"]');
      expect(page.host.querySelector("[data-add-flow]")?.getAttribute("data-add-flow")).toBe("choose");
      await page.click('[data-add-kind="phone"]');
      const flow = page.host.querySelector(".add-device")!;
      expect(flow.textContent).toContain("원격 접속(Tailscale) 켜기");
      expect(flow.textContent).toContain("같은 계정 기기끼리 직접 잇는 앱");
      // Codes cannot be issued until remote access is on.
      const codeButton = [...flow.querySelectorAll("button")].find((button) => button.textContent?.includes("보기 전용 코드"));
      expect(codeButton?.disabled).toBe(true);
      await act(async () => flow.querySelector<HTMLButtonElement>('[data-switch="remote-access"]')!.click());
      expect(remote.actions.toggle).toHaveBeenCalledOnce();
      await page.clickText("다른 기기 고르기");
      expect(page.host.querySelector("[data-add-flow]")?.getAttribute("data-add-flow")).toBe("choose");
    } finally {
      page.unmount();
    }
  });

  it("does not offer a code lookup until there is a relay server to look it up on", async () => {
    const mesh = fakeMesh(meshState());
    const page = await mount(mesh, fakeRemote(remoteState()));
    try {
      await page.click('[data-add-device="computer"]');
      await page.clickText("연결 코드 입력");
      const flow = page.host.querySelector(".add-device")!;
      expect(flow.textContent).toContain("중계 서버 주소를 먼저 입력해 주세요.");
      const code = flow.querySelector<HTMLInputElement>('input[placeholder="XXXX XXXX"]')!;
      await act(async () => type(code, "ABCD 2345"));
      const lookup = [...flow.querySelectorAll("button")].find((button) => button.textContent === "확인")!;
      expect(lookup.disabled).toBe(true);
      // Typing a relay address is enough to go on.
      const relay = flow.querySelector<HTMLInputElement>('input[placeholder="wss://relay.example.com"]')!;
      await act(async () => type(relay, "wss://relay.example"));
      expect(lookup.disabled).toBe(false);
      expect(relay.isConnected).toBe(true);
      await act(async () => lookup.click());
      expect(mesh.bridge.lookupCode).toHaveBeenCalledWith({ code: "ABCD 2345", relayUrl: "wss://relay.example" });
      // The looked-up security code is there to compare before connecting.
      expect(flow.querySelector<HTMLInputElement>('input[value="XXXX YYYY"]')).not.toBeNull();
      // Another relay: what was looked up on the first one is put away.
      await act(async () => type(relay, "wss://other.example"));
      expect(flow.querySelector<HTMLInputElement>('input[value="XXXX YYYY"]')).toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("connects by link without a relay of its own, and shows the new computer", async () => {
    const before = meshState();
    const after = meshState({ machines: [machine({ id: "m9", name: "Office Mac" })] });
    const mesh = fakeMesh(before);
    (mesh.bridge.pairByLink as ReturnType<typeof vi.fn>).mockResolvedValue(after);
    const page = await mount(mesh, fakeRemote(remoteState()));
    try {
      await page.click('[data-add-device="computer"]');
      const flow = page.host.querySelector(".add-device")!;
      expect(flow.textContent).not.toContain("중계 서버 주소를 먼저 입력해 주세요.");
      const connect = () => [...flow.querySelectorAll("button")].find((button) => button.textContent === "연결")!;
      expect(connect().disabled).toBe(true);
      await act(async () => type(flow.querySelector<HTMLInputElement>("input")!, "https://relay.example/pair#abc"));
      await act(async () => connect().click());
      expect(mesh.bridge.pairByLink).toHaveBeenCalledWith({ link: "https://relay.example/pair#abc", replace: false });
      expect(page.host.querySelector(".add-device")).toBeNull();
      await page.render(fakeMesh(after), fakeRemote(remoteState()));
      expect(page.host.querySelector(".device-detail")?.textContent).toContain("Office Mac");
    } finally {
      page.unmount();
    }
  });

  it("keeps this Mac off the relay, and its code unissued, until a relay address exists", async () => {
    const page = await mount(fakeMesh(meshState()), fakeRemote(remoteState()));
    try {
      await page.click('[data-add-device="computer"]');
      await page.click('[data-computer-mode="host"]');
      const flow = page.host.querySelector(".add-device")!;
      expect(flow.querySelector<HTMLButtonElement>('[data-switch="relay-host"]')!.disabled).toBe(true);
      const issue = [...flow.querySelectorAll("button")].find((button) => button.textContent?.includes("QR·코드 만들기"))!;
      expect(issue.disabled).toBe(true);
      expect(flow.textContent).toContain("중계 서버 주소를 먼저 입력해 주세요.");
      expect(flow.querySelector('input[placeholder="wss://relay.example.com"]')).not.toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("issues a code with this Mac's saved relay, and shows it with its security code", async () => {
    const withRelay = meshState({ hostUplink: { ...meshState().hostUplink, relayUrl: "wss://mine.example" } });
    const mesh = fakeMesh(withRelay);
    const page = await mount(mesh, fakeRemote(remoteState()));
    try {
      await page.click('[data-add-device="computer"]');
      await page.click('[data-computer-mode="host"]');
      const issue = [...page.host.querySelectorAll<HTMLButtonElement>(".add-device button")].find((button) =>
        button.textContent?.includes("QR·코드 만들기"),
      )!;
      expect(issue.disabled).toBe(false);
      await act(async () => issue.click());
      expect(mesh.bridge.issueHostPairing).toHaveBeenCalledOnce();
      const offered = meshState({
        hostUplink: {
          ...withRelay.hostUplink,
          pairing: {
            hostId: "host-self",
            fingerprint: "OFFER FFFF",
            code: "WXYZ 2345",
            deepLink: "doriface://pair#x",
            qrLink: "https://relay.example/pair#x",
            relayUrl: "wss://mine.example",
            expiresAt: new Date(Date.now() + 9 * 60_000 + 30_000).toISOString(),
          },
        },
      });
      await page.render(fakeMesh(offered), fakeRemote(remoteState()));
      const offer = page.host.querySelector("[data-host-offer]")!;
      expect(offer.textContent).toContain("WXYZ 2345");
      expect(offer.textContent).toContain("OFFER FFFF");
      expect(offer.textContent).toContain("9분 남음");
      // The raw desktop link stays out of sight; it is copied, not shown.
      expect(offer.textContent).not.toContain("doriface://");
    } finally {
      page.unmount();
    }
  });
});

describe("이 Mac 설정", () => {
  it("says no relay is set up, and will not go on one without an address", () => {
    const markup = renderToStaticMarkup(
      createElement(DeviceConnectionsView, { mesh: fakeMesh(meshState()), remote: fakeRemote(remoteState()) }),
    );
    expect(markup).toContain("아직 설정 안 됨. 중계 서버로 연결하려면 주소를 입력하세요.");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*data-switch="relay-host"/u);
  });

  it("names a saved relay by its address, and the default by name", () => {
    const own = renderToStaticMarkup(
      createElement(DeviceConnectionsView, {
        mesh: fakeMesh(meshState({ hostUplink: { ...meshState().hostUplink, relayUrl: "wss://mine.example" } })),
        remote: null,
      }),
    );
    expect(own).toContain("지금: wss://mine.example");
    const fallback = renderToStaticMarkup(
      createElement(DeviceConnectionsView, {
        mesh: fakeMesh(meshState({ defaultRelayUrl: "https://relay.example" })),
        remote: null,
      }),
    );
    expect(fallback).toContain("지금: 기본 중계 서버");
  });

  it("says why an update switched this Mac off the old shared relay, until it is closed or switched back on", async () => {
    const notice = '[data-relay-notice="legacy-default-off"]';
    const closeRelayNotice = vi.fn();
    const page = await mount(fakeMesh(meshState(), { relayNotice: true, closeRelayNotice }), null);
    try {
      expect(page.host.querySelector(notice)?.textContent).toContain(
        "예전 기본 중계 서버(공용)를 더 쓰지 않아 접속 허용을 껐습니다. 중계 서버 주소를 넣고 다시 켜 주세요.",
      );
      await page.click(`${notice} button[aria-label="닫기"]`);
      expect(closeRelayNotice).toHaveBeenCalledOnce();
      const on = meshState({ hostUplink: { ...meshState().hostUplink, enabled: true, relayUrl: "wss://mine.example" } });
      await page.render(fakeMesh(on, { relayNotice: true }), null);
      expect(page.host.querySelector(notice)).toBeNull();
      await page.render(fakeMesh(meshState()), null);
      expect(page.host.querySelector(notice)).toBeNull();
    } finally {
      page.unmount();
    }
  });

  it("flips Tailscale remote access from its row", async () => {
    const remote = fakeRemote(remoteState({ enabled: false, running: false }));
    const page = await mount(fakeMesh(meshState()), remote);
    try {
      await page.click('.device-connections__this-mac [data-switch="remote-access"]');
      expect(remote.actions.toggle).toHaveBeenCalledOnce();
    } finally {
      page.unmount();
    }
  });
});

describe("고급 › 기기 신뢰 목록", () => {
  it("starts a list from this Mac", async () => {
    const mesh = fakeMesh(meshState());
    const page = await mount(mesh, null);
    try {
      await page.clickText("목록 만들기");
      expect(mesh.bridge.foundMesh).toHaveBeenCalledWith("Studio Mac");
    } finally {
      page.unmount();
    }
  });

  it("removes a device in plain words, with the original term as small print", async () => {
    const mesh = fakeMesh(
      meshState({
        ledger: {
          founded: true,
          meshId: "mesh-1",
          recordCount: 3,
          revoked: [],
          members: [
            { signPub: "self", hostId: "host-self", name: "Studio Mac", fingerprint: "SELF", isSelf: true },
            { signPub: "other", hostId: "host-2", name: "Laptop", fingerprint: "OTHER", admitter: "self", isSelf: false },
          ],
        },
      }),
    );
    const page = await mount(mesh, null);
    try {
      const list = page.host.querySelector(".device-trust")!;
      expect(list.textContent).toContain("Studio Mac이(가) 추가함");
      expect(list.querySelector(".device-term")?.textContent).toBe("revoke");
      await page.clickText("분실·유출로 빼기");
      expect(mesh.bridge.revokeMeshMember).toHaveBeenCalledWith({ signPub: "other", reason: "compromised" });
    } finally {
      page.unmount();
    }
  });
});

describe("어떻게 연결되나요?", () => {
  it("stays folded once the user folds it", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let root = createRoot(host);
    try {
      await act(async () => root.render(createElement(HowItConnects)));
      const toggle = () => host.querySelector<HTMLButtonElement>(".device-how__toggle")!;
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      await act(async () => toggle().click());
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      expect(window.localStorage.getItem("peacock.devices.howOpen")).toBe("0");
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(createElement(HowItConnects)));
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("in English", () => {
  it("speaks plain English throughout", () => {
    setLanguageMode("en");
    const markup = renderToStaticMarkup(
      createElement(DeviceConnectionsView, { mesh: fakeMesh(meshState()), remote: fakeRemote(remoteState()) }),
    );
    for (const text of ["Connection map", "Add device", "This Mac", "How does it connect?", "Advanced › Trusted devices", "Relay server address"])
      expect(markup).toContain(text);
  });
});
