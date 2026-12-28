// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { adoptRenamedStorage } from "./renamed-storage";

describe("adoptRenamedStorage", () => {
  beforeEach(() => localStorage.clear());

  it("moves what the old name saved and leaves other keys alone", () => {
    localStorage.setItem("peacock.composer.draft.a", "draft");
    localStorage.setItem("peacock.sidebarWidth", "300");
    localStorage.setItem("peacock-native:preferences", "{}");
    localStorage.setItem("gajae:theme", "dark");
    adoptRenamedStorage(localStorage);
    expect(Object.fromEntries(Object.entries(localStorage))).toEqual({
      "themis.composer.draft.a": "draft",
      "themis.sidebarWidth": "300",
      "themis-native:preferences": "{}",
      "gajae:theme": "dark",
    });
  });

  it("takes what the old app saved after going back to it, and does not bring a sent draft back", () => {
    localStorage.setItem("peacock.sidebarWidth", "300");
    localStorage.setItem("themis.sidebarWidth", "420");
    localStorage.setItem("peacock.composer.draft.a", "draft");
    adoptRenamedStorage(localStorage);
    expect(localStorage.getItem("themis.sidebarWidth")).toBe("300");
    localStorage.removeItem("themis.composer.draft.a");
    adoptRenamedStorage(localStorage);
    expect(localStorage.getItem("themis.composer.draft.a")).toBeNull();
  });

  it("keeps the old value when the new one cannot be written", () => {
    const values = new Map([["peacock.composer.draft.a", "draft"]]);
    const full = {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
      setItem: (key: string, value: string) => {
        if (key.startsWith("themis.")) throw new Error("full");
        values.set(key, value);
      },
    } as unknown as Storage;
    expect(() => adoptRenamedStorage(full)).toThrow("full");
    expect(values.get("peacock.composer.draft.a")).toBe("draft");
  });
});
