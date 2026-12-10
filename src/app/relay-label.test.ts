import { describe, expect, it } from "vitest";
import { DEFAULT_RELAY_LABEL, relayLabel } from "./relay-label";

const DEFAULT = "https://relay-doriface.omo.dev";

describe("relayLabel", () => {
  it("prints the address of a relay the user configured", () => {
    expect(relayLabel("wss://relay.example.dev", DEFAULT)).toBe("wss://relay.example.dev");
  });

  it("names the default relay instead of printing its address", () => {
    expect(relayLabel(DEFAULT, DEFAULT)).toBe(DEFAULT_RELAY_LABEL);
    expect(relayLabel("wss://relay-doriface.omo.dev", DEFAULT)).toBe(DEFAULT_RELAY_LABEL);
    expect(relayLabel("https://relay-doriface.omo.dev/", DEFAULT)).toBe(DEFAULT_RELAY_LABEL);
  });

  it("names an absent relay", () => {
    expect(relayLabel(undefined, DEFAULT)).toBe(DEFAULT_RELAY_LABEL);
  });

  it("keeps the address when the default is not known yet", () => {
    expect(relayLabel("https://relay.example.dev", undefined)).toBe("https://relay.example.dev");
  });
});
