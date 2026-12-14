import { describe, expect, it } from "vitest";
import { GjcSdkController } from "./gjc-sdk-controller.js";

describe("dispose completeness", () => {
  it("releases every Map and Set the controller holds", () => {
    const controller = new GjcSdkController({
      workspace: "/tmp/project",
      emit: () => undefined,
    });
    const collections = () =>
      Object.entries(controller as unknown as Record<string, unknown>).filter(
        (entry): entry is [string, Map<unknown, unknown> | Set<unknown>] =>
          entry[1] instanceof Map || entry[1] instanceof Set,
      );

    const fields = collections();
    expect(fields.length).toBeGreaterThan(30);
    const probe = {
      resolve: () => undefined,
      reject: () => undefined,
      close: () => undefined,
      abort: () => undefined,
      unref: () => undefined,
      then: undefined,
    };
    for (const [, collection] of fields) {
      if (collection instanceof Map) collection.set("probe-session", probe);
      else collection.add("probe-session");
    }

    controller.dispose();

    const retained = collections()
      .filter(([, collection]) => collection.size > 0)
      .map(([name]) => name);
    expect(retained).toEqual([]);
  });
});
