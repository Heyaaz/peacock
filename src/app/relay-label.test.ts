import { afterEach, describe, expect, it } from "vitest";
import { setLanguageMode } from "../i18n";
import { isDefaultRelay, relayLabel, savedRelay } from "./relay-label";

const DEFAULT = "https://relay-doriface.omo.dev";

afterEach(() => setLanguageMode("ko"));

describe("relayLabel", () => {
  it("prints the address of a relay the user configured", () => {
    expect(relayLabel("wss://relay.example.dev", DEFAULT)).toBe("wss://relay.example.dev");
  });

  it("names the default relay instead of printing its address", () => {
    expect(relayLabel(DEFAULT, DEFAULT)).toBe("기본 중계 서버");
    expect(relayLabel("wss://relay-doriface.omo.dev", DEFAULT)).toBe("기본 중계 서버");
    expect(relayLabel("https://relay-doriface.omo.dev/", DEFAULT)).toBe("기본 중계 서버");
  });

  it("names an absent relay as the default only when there is one", () => {
    expect(relayLabel(undefined, DEFAULT)).toBe("기본 중계 서버");
    expect(relayLabel("", DEFAULT)).toBe("기본 중계 서버");
    // No default relay (MeshState.defaultRelayUrl is ""): nothing is set up yet.
    expect(relayLabel("", "")).toBe("아직 설정 안 됨");
    expect(relayLabel(undefined, undefined)).toBe("아직 설정 안 됨");
  });

  it("keeps the address when there is no default to compare with", () => {
    expect(relayLabel("https://relay.example.dev", undefined)).toBe("https://relay.example.dev");
    expect(relayLabel("https://relay.example.dev", "")).toBe("https://relay.example.dev");
  });

  it("speaks English when English is selected", () => {
    setLanguageMode("en");
    expect(relayLabel(DEFAULT, DEFAULT)).toBe("Default relay server");
    expect(relayLabel("", "")).toBe("Not set up yet");
  });
});

describe("isDefaultRelay", () => {
  it("never calls a relay the default when there is no default", () => {
    expect(isDefaultRelay(DEFAULT, "")).toBe(false);
    expect(isDefaultRelay("", "")).toBe(false);
    expect(isDefaultRelay(DEFAULT, DEFAULT)).toBe(true);
  });
});

describe("savedRelay", () => {
  it("prefers the host's own address, then the default, then nothing", () => {
    expect(savedRelay("wss://mine.example", DEFAULT)).toBe("wss://mine.example");
    expect(savedRelay("", DEFAULT)).toBe(DEFAULT);
    expect(savedRelay("  ", "")).toBe("");
    expect(savedRelay(undefined, undefined)).toBe("");
  });
});
