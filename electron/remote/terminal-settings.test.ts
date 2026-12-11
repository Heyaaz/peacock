import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteOperationsHost } from "./operations.js";
import { DeviceStore, type DeviceChange } from "./devices.js";
import { RemoteAccessService } from "./service.js";
import { RemoteSettingsStore, parseRemoteSettings } from "./settings.js";
import { TailscaleClient } from "./tailscale.js";

/** Where terminal access is kept (mobile M3): the device flag and the host's per-computer switch. */

const directories: string[] = [];
const services: RemoteAccessService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function folder(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-remote-terminal-settings-"));
  directories.push(directory);
  return directory;
}

describe("device terminal access", () => {
  it("is never part of pairing, and only a control device may get it afterwards", () => {
    const store = new DeviceStore(path.join(folder(), "remote-devices.json"));
    const viewer = store.add({ name: "Tablet", permission: "view" }).device;
    const phone = store.add({ name: "iPhone", permission: "control" }).device;
    expect(viewer.terminal).toBeUndefined();
    expect(phone.terminal).toBeUndefined();
    expect(() => store.setTerminal(viewer.id, true)).toThrow("Only a control device");
    expect(store.get(viewer.id)?.terminal).toBeUndefined();
    expect(store.setTerminal(phone.id, true).terminal).toBe(true);
    expect(store.list().find((device) => device.id === phone.id)?.terminal).toBe(true);
    expect(store.setTerminal(phone.id, false).terminal).toBeUndefined();
  });

  it("tells listeners when it changes, and drops with a downgrade to view", () => {
    const store = new DeviceStore(path.join(folder(), "remote-devices.json"));
    const changes: DeviceChange[] = [];
    store.subscribe((change) => changes.push(change));
    const phone = store.add({ name: "iPhone", permission: "control" }).device;
    store.setTerminal(phone.id, true);
    store.setPermission(phone.id, "view");
    expect(store.get(phone.id)?.terminal).toBeUndefined();
    expect(changes.map((change) => change.type)).toEqual(["added", "terminal", "permission"]);
    expect(changes[1]).toMatchObject({ deviceId: phone.id, terminal: true });
  });

  it("survives a restart, and a hand-edited file cannot give it to a view device", () => {
    const directory = folder();
    const file = path.join(directory, "remote-devices.json");
    const store = new DeviceStore(file);
    const phone = store.add({ name: "iPhone", permission: "control" }).device;
    const viewer = store.add({ name: "Tablet", permission: "view" }).device;
    store.setTerminal(phone.id, true);
    expect(new DeviceStore(file).get(phone.id)?.terminal).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { devices: Array<Record<string, unknown>> };
    for (const device of saved.devices) device.terminal = device.id === viewer.id ? true : "yes";
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new DeviceStore(file);
    expect(reloaded.get(viewer.id)?.terminal).toBeUndefined();
    expect(reloaded.get(phone.id)?.terminal).toBeUndefined();
  });
});

describe("terminal computers setting", () => {
  it("is off when the file predates it, and keeps only machine IDs, once each", () => {
    expect(parseRemoteSettings({ enabled: true, port: 9000 }).terminalMachines).toEqual([]);
    expect(parseRemoteSettings(undefined).terminalMachines).toEqual([]);
    expect(parseRemoteSettings({ terminalMachines: "machine-air" }).terminalMachines).toEqual([]);
    expect(
      parseRemoteSettings({ terminalMachines: ["machine-air", "machine-air", "../etc", 7, "", "a b", "machine_2"] })
        .terminalMachines,
    ).toEqual(["machine-air", "machine_2"]);
  });

  it("is kept when the other settings change", async () => {
    const directory = folder();
    const settings = new RemoteSettingsStore(directory);
    const instance = service(directory, settings);
    const allowed = await instance.setTerminalMachine("machine-air", true);
    expect(allowed.terminalMachines).toEqual(["machine-air"]);
    await instance.setPort(20_000 + Math.floor(Math.random() * 20_000));
    expect(settings.get().terminalMachines).toEqual(["machine-air"]);
    expect(new RemoteSettingsStore(directory).get().terminalMachines).toEqual(["machine-air"]);
    const refused = await instance.setTerminalMachine("machine-air", false);
    expect(refused.terminalMachines).toEqual([]);
    await expect(instance.setTerminalMachine("../x", true)).rejects.toThrow("Machine ID is invalid");
  });

  it("puts terminal access on the device rows the settings page reads", async () => {
    const directory = folder();
    const devices = new DeviceStore(path.join(directory, "remote-devices.json"));
    const phone = devices.add({ name: "iPhone", permission: "control" }).device;
    const instance = service(directory, new RemoteSettingsStore(directory), devices);
    const state = await instance.setDeviceTerminal(phone.id, true);
    expect(state.devices.find((device) => device.id === phone.id)?.terminal).toBe(true);
    const viewer = devices.add({ name: "Tablet", permission: "view" }).device;
    await expect(instance.setDeviceTerminal(viewer.id, true)).rejects.toThrow("Only a control device");
  });
});

function service(directory: string, settings: RemoteSettingsStore, devices?: DeviceStore): RemoteAccessService {
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const instance = new RemoteAccessService({
    userDataDirectory: directory,
    webRoot,
    version: "0.1.0",
    workspace: () => "/tmp/ws",
    host: {} as RemoteOperationsHost,
    settings,
    ...(devices ? { devices } : {}),
    tailscale: new TailscaleClient({ runner: async () => ({ stdout: "", stderr: "not found", code: 1 }) }),
  });
  services.push(instance);
  return instance;
}
