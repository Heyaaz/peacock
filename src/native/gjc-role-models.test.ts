import { describe, expect, it, vi } from "vitest";
import { GjcRoleModels, parseGjcModels, splitSelector } from "./gjc-role-models";

const LISTING = `Canonical models
canonical  selected  variants  context  max-out

Provider models
provider        model                    context  max-out  thinking           images
amazon-bedrock  openai.gpt-6-astra       1.1M     128K     low,medium,high    yes
opencodex       gpt-6.3-astra            872K     128K     low,medium,high    yes
opencodex       opencode-go/glm-5.4      950K     131K     -                  no
`;

const ASTRA = { provider: "opencodex", modelId: "gpt-6.3-astra", thinkingLevel: "medium" };
const session = { acpSessionId: "acp-1", workspace: "/work" };

function gjc(answer: (args: string[]) => unknown = () => ({ applied: true, application: "session" })) {
  const roles = {
    roles: [
      { role: "critic", effective: ASTRA, source: "profile" },
      { role: "executor", effective: ASTRA, source: "session" },
    ],
    defaults: {
      roles: [
        { role: "default", target: "modelRoles", global: ["amazon-bedrock/openai.gpt-6-astra:high"], effective: ASTRA, source: "global" },
        { role: "critic", target: "task.agentModelOverrides", global: ["opencodex/gpt-6.3-astra:medium", "opencodex/opencode-go/glm-5.4"], source: "profile" },
        { role: "planner", target: "task.agentModelOverrides", global: [], source: "default" },
        { role: "image", target: "modelRoles", global: [], source: "default" },
      ],
    },
  };
  const run = vi.fn(async (args: string[], _cwd: string) =>
    JSON.stringify({ ok: true, result: args.includes("model.roles.get") ? roles : answer(args) }),
  );
  const listModels = vi.fn(async () => LISTING);
  const written = () =>
    run.mock.calls.flatMap(([args]) => (args.includes("--json-input") ? [JSON.parse(args[args.indexOf("--json-input") + 1]!) as unknown] : []));
  return { client: new GjcRoleModels({ run, listModels }), run, listModels, written };
}

describe("GJC role models", () => {
  it("reads the provider models out of the listing", () => {
    expect(parseGjcModels(LISTING)).toHaveLength(3);
    expect(parseGjcModels(LISTING)[0]).toMatchObject({ value: "amazon-bedrock/openai.gpt-6-astra", contextWindow: 1_100_000, maxOutput: 128_000, thinkingLevels: ["low", "medium", "high"], input: ["text", "image"] });
    expect(parseGjcModels(LISTING)[2]).toMatchObject({ value: "opencodex/opencode-go/glm-5.4", reasoning: false, input: ["text"] });
    expect(parseGjcModels("No models available.")).toEqual([]);
    expect(splitSelector("a/b:high")).toEqual({ model: "a/b", thinking: "high" });
    expect(splitSelector("bedrock/x-v1:0")).toEqual({ model: "bedrock/x-v1:0" });
  });

  it("shows what this chat runs, and only its own choices as set", async () => {
    const { client, listModels } = gjc();
    const snapshot = await client.snapshot(session, "session", "astra");
    expect(snapshot).toMatchObject({ scope: "session", activePreset: "astra" });
    expect(snapshot.roles.map((role) => [role.id, role.model, role.autoModel, role.source])).toEqual([
      ["executor", "opencodex/gpt-6.3-astra", undefined, "session"],
      ["critic", undefined, "opencodex/gpt-6.3-astra", "preset"],
    ]);
    await client.snapshot(session, "global", "astra");
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("answers with the models it knows while it asks for them again", async () => {
    let now = 0;
    let release = (_: string): void => undefined;
    const listModels = vi.fn(async () => LISTING);
    const run = async () => JSON.stringify({ ok: true, result: { roles: [] } });
    const client = new GjcRoleModels({ run, listModels, now: () => now });
    client.warm();
    now = 61_000;
    listModels.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    expect((await client.snapshot(session, "session", undefined)).models).toHaveLength(3);
    release("No models available.");
    await Promise.resolve();
    await vi.waitFor(async () => expect((await client.snapshot(session, "session", undefined)).models).toEqual([]));
    expect(listModels).toHaveBeenCalledTimes(2);
    now = 122_000;
    listModels.mockRejectedValueOnce(new Error("offline"));
    expect((await client.snapshot(session, "session", undefined)).models).toEqual([]);
  });

  it("shows the saved defaults rather than what the preset replaced them with", async () => {
    const snapshot = await gjc().client.snapshot(session, "global", "astra");
    expect(snapshot.roles.map((role) => [role.id, role.model, role.thinking, role.fallbacks])).toEqual([
      ["default", "amazon-bedrock/openai.gpt-6-astra", "high", []],
      ["planner", undefined, undefined, []],
      ["critic", "opencodex/gpt-6.3-astra", "medium", ["opencodex/opencode-go/glm-5.4"]],
    ]);
  });

  it("shows the model a role is set to when GJC has not resolved it", async () => {
    const run = async () => JSON.stringify({ ok: true, result: { roles: [{ role: "critic", configured: "opencodex/gpt-6.3-astra:high", effective: null, source: "global" }] } });
    const { roles } = await new GjcRoleModels({ run, listModels: async () => LISTING }).snapshot(session, "session", undefined);
    expect(roles[0]).toMatchObject({ autoModel: "opencodex/gpt-6.3-astra", thinking: "high", source: "global" });
  });

  it("sets and clears a role for one chat", async () => {
    const { client, run, written } = gjc();
    await client.setSessionRole(session, "planner", "opencodex/opencode-go/glm-5.4");
    await client.setSessionRole(session, "planner", null);
    expect(run.mock.calls[0]).toEqual([
      ["sdk", "session", "raw", "control", "acp-1", "--op", "model.role.set", "--json-input", '{"role":"planner","modelId":"opencodex/opencode-go/glm-5.4"}', "--json"],
      "/work",
    ]);
    expect(written()[1]).toEqual({ role: "planner", modelId: null });
  });

  it("keeps the rest of a role's chain when one part of the default changes", async () => {
    const chainAfter = async (change: Parameters<GjcRoleModels["changeDefaults"]>[1]) => {
      const { client, written } = gjc();
      await client.changeDefaults(session, change);
      return (written()[0] as { roles: { chain: unknown }[] }).roles[0]!.chain;
    };
    expect(await chainAfter({ type: "role", role: "critic", model: "opencodex/gpt-6.3-astra", thinking: "high" })).toEqual(["opencodex/gpt-6.3-astra:high", "opencodex/opencode-go/glm-5.4"]);
    expect(await chainAfter({ type: "role", role: "critic", model: "opencodex/gpt-6.3-astra", thinking: null })).toEqual(["opencodex/gpt-6.3-astra", "opencodex/opencode-go/glm-5.4"]);
    expect(await chainAfter({ type: "role", role: "critic", model: "opencodex/opencode-go/glm-5.4", thinking: null })).toEqual(["opencodex/opencode-go/glm-5.4"]);
    expect(await chainAfter({ type: "role", role: "critic", model: null })).toBeNull();
    expect(await chainAfter({ type: "fallbacks", role: "critic", chain: [] })).toEqual(["opencodex/gpt-6.3-astra:medium"]);
  });

  it("refuses a chain GJC would refuse, before writing anything", async () => {
    const { client, written } = gjc();
    await expect(client.changeDefaults(session, { type: "fallbacks", role: "planner", chain: ["a/b"] })).rejects.toThrow("먼저");
    await expect(client.changeDefaults(session, { type: "fallbacks", role: "critic", chain: ["opencodex/gpt-6.3-astra"] })).rejects.toThrow("이미");
    await expect(client.changeDefaults(session, { type: "cycle", order: [] })).rejects.toThrow();
    expect(written()).toEqual([]);
  });

  it("says when GJC is too old, refuses a change, or cannot tell whether it saved", async () => {
    const old = new GjcRoleModels({ run: async () => Promise.reject(new Error("exit 2")), listModels: async () => LISTING });
    await expect(old.snapshot(session, "session", undefined)).rejects.toThrow("0.24.0");
    await expect(old.setSessionRole(session, "critic", "a/b")).rejects.toThrow("받지 않았습니다");
    await expect(gjc(() => ({ application: "recovery-required" })).client.setSessionRole(session, "critic", "a/b")).rejects.toThrow("확인하지 못했습니다");
  });
});
