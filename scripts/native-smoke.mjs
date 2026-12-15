import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const realStart = args.includes("--real-start");
const appFlag = args.indexOf("--app");
const appBinary = appFlag >= 0 && args[appFlag + 1]
  ? path.resolve(args[appFlag + 1])
  : path.join(repoRoot, "src-tauri", "target", "debug", "bundle", "macos", "Peacock Native.app", "Contents", "MacOS", "peacock-native");

const fakeOmp = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const text = (role, value) => ({ role, content: [{ type: "text", text: value }] });
send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576 });
let promptId = null;
let promptMessage = "";
const assistant = { role: "assistant", content: [] };
const finish = () => {
  send({ type: "message_start", messageId: "a1", message: assistant });
  send({ type: "message_update", messageId: "a1", message: assistant, assistantMessageEvent: { type: "text_start", contentIndex: 0, block: { type: "text", text: "" } } });
  send({ type: "message_update", messageId: "a1", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "NATIVE_" } });
  send({ type: "message_update", messageId: "a1", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "SMOKE_OK" } });
  send({ type: "message_update", messageId: "a1", message: assistant, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "NATIVE_SMOKE_OK" } });
  send({ type: "message_end", messageId: "a1", message: text("assistant", "NATIVE_SMOKE_OK") });
  send({ type: "turn_end", message: { ...text("assistant", "NATIVE_SMOKE_OK"), stopReason: "stop" } });
  send({ type: "agent_end" });
  send({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
};
const stateData = {
  model: { provider: "fake", id: "native-smoke", name: "fake/native-smoke" },
  sessionId: "smoke-session",
  thinkingLevel: "off",
  configuredThinkingLevel: "off",
  contextUsage: { percent: 0, tokens: 0, contextWindow: 100000 },
  todoPhases: [],
  queuedMessages: { steering: [], followUp: [] },
};
const modelPicker = {
  rows: [
    {
      provider: "fake",
      id: "native-smoke",
      name: "fake/native-smoke",
      label: "fake/native-smoke",
      current: true,
      available: true,
    },
  ],
  recent: 1,
};
const commandData = {
  commands: [
    { name: "compact", description: "Compact the session" },
    { name: "context", description: "Show context usage" },
  ],
};
const responses = {
  get_state: stateData,
  get_available_commands: commandData,
  get_model_picker: modelPicker,
  get_available_models: { models: [{ provider: "fake", id: "native-smoke", name: "fake/native-smoke" }] },
  get_login_providers: { providers: [] },
  get_messages: { messages: [] },
  get_session_stats: { cost: 0, tokens: {}, assistantMessages: 0, userMessages: 0, toolCalls: 0 },
  goal: { goal: null },
  get_subagents: { subagents: [] },
  get_subagent_messages: { messages: [] },
  get_tree: { tree: [], leafId: null },
  get_branch_messages: { messages: [] },
  set_model: { model: stateData.model },
  set_thinking_level: { level: "off" },
  cycle_thinking_level: { level: "off" },
  set_fast_mode: { enabled: false },
  set_slow_mode: { enabled: false },
  set_auto_compaction: { enabled: false },
  set_auto_retry: { enabled: false },
  compact: { compacted: true },
  navigate_tree: { cancelled: false },
  export_html: { path: "" },
  promote_queued_message: { promoted: false },
  remove_queued_message: { removed: false },
  abort_and_deliver_queue: { aborted: true },
  cancel_subagent: { cancelled: false },
  steer_subagent: {},
  btw: { answered: true },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    if (frame.message === "/context") {
      send({ type: "command_output", text: "Context usage: 0 / 100000 tokens (0%)" });
      send({ type: "response", id: frame.id, command: "prompt", success: true, data: { agentInvoked: false } });
      send({ type: "prompt_result", id: frame.id, agentInvoked: false, status: "completed", sessionSettled: true });
      return;
    }
    promptId = frame.id;
    promptMessage = frame.message;
    send({ type: "response", id: frame.id, command: "prompt", success: true, data: { agentInvoked: true } });
    send({ type: "agent_start" });
    send({ type: "message_start", messageId: "u1", message: text("user", promptMessage) });
    send({ type: "message_end", messageId: "u1", message: text("user", promptMessage) });
    send({ type: "tool_execution_start", toolCallId: "call-smoke", toolName: "bash", args: { command: "printf NATIVE_SMOKE" } });
    send({ type: "extension_ui_request", id: "smoke-approval", method: "select", title: "Allow tool: bash" + String.fromCharCode(10) + "Command: printf NATIVE_SMOKE", options: ["Approve", "Deny"] });
  } else if (frame.type === "extension_ui_response" && frame.id === "smoke-approval") {
    const approved = frame.value === "Approve" || frame.confirmed === true;
    if (approved) {
      send({ type: "tool_execution_update", toolCallId: "call-smoke", toolName: "bash", partialResult: { content: [{ type: "text", text: "NATIVE_SMOKE" }] } });
      send({ type: "tool_execution_end", toolCallId: "call-smoke", toolName: "bash", result: { content: [{ type: "text", text: "NATIVE_SMOKE" }] }, isError: false });
    }
    finish();
  } else if (frame.type === "abort") {
    send({ type: "response", id: frame.id, command: "abort", success: true, data: {} });
  } else if (frame.type === "set_session_name" || frame.type === "negotiate_protocol" || frame.type === "set_event_filter" || frame.type === "set_ask_dialog" || frame.type === "set_subagent_subscription") {
    send({ type: "response", id: frame.id, command: frame.type, success: true, data: {} });
  } else if (frame.type in responses) {
    send({ type: "response", id: frame.id, command: frame.type, success: true, data: responses[frame.type] });
  } else {
    send({ type: "response", id: frame.id, command: String(frame.type ?? "unknown"), success: true, data: {} });
  }
});
`;

let fakeOmpPath = null;
let tempDir = null;
if (!realStart) {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "peacock-native-smoke-"));
  fakeOmpPath = path.join(tempDir, "fake-omp");
  await writeFile(fakeOmpPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeOmpPath + ".mjs")} "$@"\n`);
  await writeFile(fakeOmpPath + ".mjs", fakeOmp);
  await chmod(fakeOmpPath, 0o755);
}

function parseReport(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" ? parsed : { status: "fail", detail: "invalid report" };
  } catch {
    return { status: "fail", detail: `invalid report: ${body.slice(0, 200)}` };
  }
}

const result = await new Promise((resolve) => {
  let child = null;
  let output = "";
  let settled = false;
  let timer = null;
  let server = null;

  const finish = async (passed, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((done) => setTimeout(done, 3000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    if (server) server.close();
    resolve({ passed, ...value, output });
  };

  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      response.end("ok");
      const report = parseReport(body);
      void finish(true, { report });
    });
  });
  server.on("error", (error) => void finish(false, { error: String(error) }));
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") {
      void finish(false, { error: "server address unavailable" });
      return;
    }
    const env = {
      ...process.env,
      PEACOCK_NATIVE_SMOKE_DATA: tempDir,
      PEACOCK_NATIVE_SMOKE_URL: `http://127.0.0.1:${address.port}/report`,
      PEACOCK_NATIVE_SMOKE_MODE: realStart ? "start" : "chat",
    };
    if (realStart) delete env.OMP_PATH;
    else env.OMP_PATH = fakeOmpPath;
    try {
      child = spawn(appBinary, [], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      void finish(false, { error: String(error) });
      return;
    }
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.on("error", (error) => void finish(false, { error: String(error) }));
    child.on("exit", (code) => {
      if (!settled) void finish(false, { error: `app exited before reporting (${code})` });
    });
    timer = setTimeout(() => void finish(false, { error: "smoke timed out" }), 45000);
  });
});

if (tempDir) await rm(tempDir, { recursive: true, force: true });
console.log(JSON.stringify(result, null, 2));
process.exit(result.passed && result.report?.status === "pass" ? 0 : 1);
