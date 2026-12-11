/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { transform } from "esbuild";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract";
import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import type { RemoteAccessState, RemoteDeviceSummary, RemoteTerminalBridge } from "../../shared/remote-protocol";
import { setLanguageMode } from "../i18n";
import { DeviceDetail } from "./device-detail";
import type { MeshConnections } from "./mesh-connections";
import type { RemoteAccess } from "./remote-access";
import { RemoteTerminalPane } from "./remote-terminal-pane";
import { remoteTerminalProblem } from "./remote-terminal-problem";

/** The switches that grant another computer's terminals (mobile M3), and the phone's read-only screen. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setLanguageMode("ko");
  document.body.innerHTML = "";
});

function remoteState(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    enabled: true,
    running: true,
    port: 8791,
    tailscale: { installed: true, connected: true, serveEnabled: true },
    devices: [],
    pairing: null,
    terminalMachines: [],
    ...overrides,
  };
}

function fakeRemote(state: RemoteAccessState, withTerminals = true): RemoteAccess {
  return {
    state,
    busy: null,
    error: "",
    qr: "",
    portDraft: "8791",
    actions: {
      toggle: vi.fn(async () => true),
      refresh: vi.fn(async () => true),
      editPort: vi.fn(),
      applyPort: vi.fn(async () => true),
      issueCode: vi.fn(async () => true),
      clearCode: vi.fn(async () => true),
      setDevicePermission: vi.fn(async () => true),
      revokeDevice: vi.fn(async () => true),
      ...(withTerminals
        ? { setDeviceTerminal: vi.fn(async () => true), setTerminalMachine: vi.fn(async () => true) }
        : {}),
    },
  };
}

const phone = (overrides: Partial<RemoteDeviceSummary> = {}): RemoteDeviceSummary => ({
  id: "p1",
  name: "iPhone",
  permission: "control",
  createdAt: new Date(0).toISOString(),
  ...overrides,
});

const air: RemoteMachineSummary = {
  id: "machine-air",
  hostId: "host-air",
  name: "Air",
  fingerprint: "AAAA",
  relayUrl: "wss://relay.example",
  status: "connected",
  addedAt: new Date(0).toISOString(),
};

function fakeMesh(): MeshConnections {
  return {
    bridge: { getState: vi.fn(), listTerminals: vi.fn(async () => []) },
    state: null,
    busy: null,
    error: "",
    run: vi.fn(async () => true),
  } as unknown as MeshConnections;
}

async function render(element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return host;
}

function switchNamed(host: HTMLElement, name: string): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>(`[data-switch="${name}"]`);
}

describe("phone detail: 터미널 권한", () => {
  it("turns terminal access on for a control device", async () => {
    const remote = fakeRemote(remoteState());
    const host = await render(createElement(DeviceDetail, { target: { kind: "phone", device: phone() }, mesh: null, remote, onClose: vi.fn() }));
    const toggle = switchNamed(host, "device-terminal")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    expect(remote.actions.setDeviceTerminal).toHaveBeenCalledWith("p1", true);
  });

  it("shows it on, and turns it off", async () => {
    const remote = fakeRemote(remoteState());
    const host = await render(
      createElement(DeviceDetail, { target: { kind: "phone", device: phone({ terminal: true }) }, mesh: null, remote, onClose: vi.fn() }),
    );
    const toggle = switchNamed(host, "device-terminal")!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("이미 본 화면은 권한을 거둬도 지워지지 않습니다.");
    await act(async () => toggle.click());
    expect(remote.actions.setDeviceTerminal).toHaveBeenCalledWith("p1", false);
  });

  it("cannot be turned on for a view-only device, and says why", async () => {
    const remote = fakeRemote(remoteState());
    const host = await render(
      createElement(DeviceDetail, { target: { kind: "phone", device: phone({ permission: "view" }) }, mesh: null, remote, onClose: vi.fn() }),
    );
    expect(switchNamed(host, "device-terminal")!.disabled).toBe(true);
    expect(host.textContent).toContain("터미널 권한은 조작 가능 기기만 켤 수 있습니다.");
  });

  it("is not drawn for a host without terminal switches", async () => {
    const host = await render(
      createElement(DeviceDetail, { target: { kind: "phone", device: phone() }, mesh: null, remote: fakeRemote(remoteState(), false), onClose: vi.fn() }),
    );
    expect(switchNamed(host, "device-terminal")).toBeNull();
  });
});

describe("computer detail: 휴대폰에서 이 컴퓨터 터미널 허용", () => {
  it("allows the computer's shells on phones", async () => {
    const remote = fakeRemote(remoteState());
    const host = await render(createElement(DeviceDetail, { target: { kind: "machine", machine: air }, mesh: fakeMesh(), remote, onClose: vi.fn() }));
    const toggle = switchNamed(host, "machine-terminal")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain("이 Mac 자신의 터미널은 열리지 않습니다.");
    await act(async () => toggle.click());
    expect(remote.actions.setTerminalMachine).toHaveBeenCalledWith("machine-air", true);
  });

  it("shows an allowed computer on, and refuses it again", async () => {
    const remote = fakeRemote(remoteState({ terminalMachines: ["machine-air"] }));
    const host = await render(createElement(DeviceDetail, { target: { kind: "machine", machine: air }, mesh: fakeMesh(), remote, onClose: vi.fn() }));
    const toggle = switchNamed(host, "machine-terminal")!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(remote.actions.setTerminalMachine).toHaveBeenCalledWith("machine-air", false);
  });

  it("has no switch without the phone side of the host", async () => {
    const host = await render(createElement(DeviceDetail, { target: { kind: "machine", machine: air }, mesh: fakeMesh(), remote: null, onClose: vi.fn() }));
    expect(switchNamed(host, "machine-terminal")).toBeNull();
  });
});

const session: AgentSession = {
  id: "terminal-air",
  title: "Air · zsh",
  subtitle: "~",
  workspace: "~",
  runtime: "terminal" as AgentSession["runtime"],
  status: "idle",
  updatedAt: "",
  pinned: false,
  unread: false,
  accent: "#fff",
  ownership: "gajae",
  attachment: "attached",
  agentKind: "shell",
  machineId: "machine-air",
  machineName: "Air",
};

describe("phone: another computer's terminal screen", () => {
  it("shows the screen as text, and reads it again on refresh", async () => {
    const bridge: RemoteTerminalBridge = {
      readScreen: vi.fn(async () => ({ text: "<b>$ ls</b>", complete: true, at: new Date(0).toISOString() })),
    };
    const host = await render(createElement(RemoteTerminalPane, { session, bridge }));
    await act(async () => undefined);
    const screen = host.querySelector(".remote-terminal__screen")!;
    // text, never markup
    expect(screen.textContent).toBe("<b>$ ls</b>");
    expect(screen.querySelector("b")).toBeNull();
    expect(bridge.readScreen).toHaveBeenCalledWith("terminal-air", 200);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="화면 새로고침"]')!.click());
    expect(bridge.readScreen).toHaveBeenCalledTimes(2);
  });

  it("says to open an unopened terminal on the desktop", async () => {
    const bridge: RemoteTerminalBridge = {
      readScreen: vi.fn(async () => {
        throw Object.assign(new Error("Open this terminal on the desktop first"), { status: 409 });
      }),
    };
    const host = await render(createElement(RemoteTerminalPane, { session, bridge }));
    await act(async () => undefined);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("데스크톱에서 먼저 이 터미널을 여세요.");
  });

  it.each([
    [403, "이 기기에서는 이 터미널을 볼 수 없습니다. 데스크톱에서 터미널 권한을 확인하세요."],
    [410, "이 터미널은 종료되었습니다."],
    [429, "화면을 읽는 중입니다. 잠시 후 다시 시도하세요."],
    [502, "다른 컴퓨터가 응답하지 않습니다."],
  ])("names a %s for what it is", (status, message) => {
    expect(remoteTerminalProblem(Object.assign(new Error("x"), { status }))).toBe(message);
  });

  it("has a stylesheet that parses", async () => {
    const source = readFileSync("src/app/remote-terminal.css", "utf8");
    const result = await transform(source, { loader: "css", logLevel: "silent" });
    expect(result.warnings).toEqual([]);
  });
});
