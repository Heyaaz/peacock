import { describe, expect, it } from "vitest";
import { describeApprovalInput } from "./approval-summary";

const call = (name: string, input: unknown, extra: { targetPath?: string } = {}) => ({
  name,
  command: typeof input === "string" ? input : JSON.stringify(input, null, 2),
  ...extra,
});

describe("describeApprovalInput", () => {
  it("reads a shell call's command by its name", () => {
    expect(describeApprovalInput(call("bash", { command: "git status --short", timeout: 30 }))).toEqual({
      fields: [{ key: "command", label: "실행할 명령", value: "git status --short", code: true }],
      rest: [{ key: "timeout", value: "30" }],
    });
  });

  it("names the file argument for what the tool does to it", () => {
    const label = (tool: string) => describeApprovalInput(call(tool, { path: "src/a.ts" })).fields[0]?.label;
    expect(label("edit")).toBe("바꿀 파일");
    expect(label("write")).toBe("바꿀 파일");
    expect(label("read")).toBe("읽을 파일");
    expect(label("delete_file")).toBe("지울 파일");
    expect(label("grep")).toBe("살펴볼 경로");
    expect(label("mystery")).toBe("대상 경로");
  });

  it("treats file_path, filePath and File-Path as the same argument", () => {
    for (const key of ["file_path", "filePath", "File-Path"])
      expect(describeApprovalInput(call("edit", { [key]: "a.ts" })).fields).toEqual([
        { key, label: "바꿀 파일", value: "a.ts", code: true },
      ]);
  });

  it("reads an address, recipients, subject and body of a tool it has never seen", () => {
    const description = describeApprovalInput(
      call("send_email", {
        body: "<p>Hello</p><p>See you</p>",
        subject: "Lunch",
        to: ["sam@example.test", "kim@example.test"],
        url: "https://example.test/menu",
      }),
    );
    expect(description.fields).toEqual([
      { key: "url", label: "열 주소", value: "https://example.test/menu", code: true },
      { key: "to", label: "받는 사람", value: "sam@example.test, kim@example.test", code: false },
      { key: "subject", label: "메일 제목", value: "Lunch", code: false },
      { key: "body", label: "내용", value: "Hello\nSee you", code: false },
    ]);
    expect(description.rest).toEqual([]);
  });

  it("keeps an argument it has no words for as a key: value line, never as JSON", () => {
    const description = describeApprovalInput(
      call("deploy", {
        command: "make ship",
        target: { env: "prod", regions: ["ap", "eu"] },
        dryRun: false,
        retries: 3,
      }),
    );
    expect(description.rest).toEqual([
      { key: "target", value: "env: prod · regions: ap, eu" },
      { key: "dryRun", value: "false" },
      { key: "retries", value: "3" },
    ]);
    expect(description.rest.map((line) => line.value).join("")).not.toMatch(/[{}"]/u);
  });

  it("names the folder a command runs in", () => {
    expect(describeApprovalInput(call("bash", { command: "ls", cwd: "/work/app" })).fields.map((field) => field.label)).toEqual([
      "실행할 명령",
      "실행 위치",
    ]);
  });

  it("drops empty arguments", () => {
    expect(describeApprovalInput(call("bash", { command: "ls", env: {}, cwd: "", note: null }))).toEqual({
      fields: [{ key: "command", label: "실행할 명령", value: "ls", code: true }],
      rest: [],
    });
  });

  it("shows a plain-text input as the command for a shell tool and as the request for another", () => {
    expect(describeApprovalInput(call("bash", "npm test")).fields).toEqual([
      { key: "command", label: "실행할 명령", value: "npm test", code: true },
    ]);
    expect(describeApprovalInput(call("custom", "do the thing")).fields).toEqual([
      { key: "request", label: "요청 내용", value: "do the thing", code: true },
    ]);
  });

  it("uses the call's own path when the input has none, and does not repeat one it has", () => {
    expect(describeApprovalInput({ name: "edit", targetPath: "src/b.ts" }).fields).toEqual([
      { key: "path", label: "바꿀 파일", value: "src/b.ts", code: true },
    ]);
    expect(describeApprovalInput(call("edit", { path: "src/a.ts" }, { targetPath: "src/b.ts" })).fields).toHaveLength(1);
  });

  it("leaves out the file and the patch when the card shows a diff", () => {
    const edit = call("edit", { path: "src/a.ts", input: "*** Update File: src/a.ts" });
    expect(describeApprovalInput(edit).fields.map((field) => field.label)).toEqual(["바꿀 파일", "변경 내용"]);
    expect(describeApprovalInput(edit, { diffShown: true })).toEqual({ fields: [], rest: [] });
    expect(describeApprovalInput({ name: "edit", targetPath: "src/b.ts" }, { diffShown: true }).fields).toEqual([]);
  });

  it("says nothing for a call with no input", () => {
    expect(describeApprovalInput({ name: "bash" })).toEqual({ fields: [], rest: [] });
  });

  it("keeps the fields that arrived before a cut-off preview", () => {
    const preview = '{"command":"echo hi","content":"abc [Preview truncated; full content available as artifact]';
    expect(describeApprovalInput({ name: "bash", command: preview }).fields[0]).toMatchObject({
      label: "실행할 명령",
      value: "echo hi",
    });
  });

  it("cuts a very long value and says it did", () => {
    const [field] = describeApprovalInput(call("write", { content: "x".repeat(5_000) })).fields;
    expect(field?.value.length).toBeLessThan(1_300);
    expect(field?.value.endsWith("…")).toBe(true);
    expect(field?.truncated).toBe(true);
  });

  it("never cuts a command, however long: it is what gets approved", () => {
    const command = `echo ${"x".repeat(5_000)} && rm -rf /tmp/never-seen`;
    const [field] = describeApprovalInput(call("bash", { command })).fields;
    expect(field?.value).toBe(command);
    expect(field?.truncated).toBeUndefined();
    for (const key of ["cmd", "commandLine", "script"]) {
      const [other] = describeApprovalInput(call("run", { [key]: command })).fields;
      expect(other?.value, key).toBe(command);
    }
    expect(describeApprovalInput(call("bash", command)).fields[0]).toMatchObject({ key: "command", value: command });
  });

  it("marks only the values it cut, in the fields and in the folded list", () => {
    const description = describeApprovalInput(
      call("deploy", { command: "make ship", content: "y".repeat(2_000), note: "z".repeat(500), tag: "short" }),
    );
    expect(description.fields.map((field) => [field.key, field.truncated])).toEqual([
      ["command", undefined],
      ["content", true],
    ]);
    expect(description.rest.map((entry) => [entry.key, entry.truncated])).toEqual([
      ["note", true],
      ["tag", undefined],
    ]);
    expect(description.rest[0]?.value.length).toBeLessThanOrEqual(201);
  });

  it("marks a value that hides arguments nested too deep to show", () => {
    const deep = { a: { b: { c: { d: { e: "hidden" } } } } };
    const [entry] = describeApprovalInput(call("deploy", { plan: deep })).rest;
    expect(entry).toMatchObject({ key: "plan", truncated: true });
    expect(entry?.value).toContain("…");
    const [field] = describeApprovalInput(call("deploy", { command: deep })).fields;
    expect(field?.truncated).toBe(true);
    const [shallow] = describeApprovalInput(call("deploy", { plan: { a: { b: { c: 1 } } } })).rest;
    expect(shallow).toEqual({ key: "plan", value: "a: b: c: 1" });
  });

  it("marks a plain-text request that is not a shell command when it is cut", () => {
    const [field] = describeApprovalInput(call("custom", "q".repeat(3_000))).fields;
    expect(field).toMatchObject({ key: "request", truncated: true });
  });
});
