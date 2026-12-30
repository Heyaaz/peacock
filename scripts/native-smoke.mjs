import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const realStart = args.includes("--real-start");
const browserMode = args.includes("--browser");
const measure = args.includes("--measure");
const attachMode = args.includes("--attach");
const steerMode = args.includes("--steer") ? "steer" : args.includes("--steer-omp") ? "steer-omp" : null;

async function run(command, argv) {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(command, argv, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
}

async function webkitPids() {
  const out = await run("ps", ["-axo", "pid=,comm="]);
  return new Set(out.split("\n").map((line) => line.trim()).filter((line) => /com\.apple\.WebKit\./u.test(line)).map((line) => Number(line.split(/\s+/u)[0])));
}

async function footprint(pid) {
  const out = await run("vmmap", ["--summary", String(pid)]);
  const match = out.match(/Physical footprint:\s+([\d.]+)([KMG])/u);
  if (!match) return null;
  const scale = { K: 1 / 1024, M: 1, G: 1024 }[match[2]];
  return Number((Number(match[1]) * scale).toFixed(1));
}

async function measureApp(pid, before) {
  const after = await webkitPids();
  const helpers = [...after].filter((id) => !before.has(id));
  const names = await run("ps", ["-o", "pid=,comm=", "-p", [pid, ...helpers].join(",")]);
  const rows = [];
  for (const line of names.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
    const id = Number(line.split(/\s+/u)[0]);
    rows.push({ pid: id, name: line.slice(String(id).length).trim().split("/").pop(), footprintMiB: await footprint(id) });
  }
  const total = rows.reduce((sum, row) => sum + (row.footprintMiB ?? 0), 0);
  return { rows, totalMiB: Number(total.toFixed(1)) };
}
const appFlag = args.indexOf("--app");
const appBinary = appFlag >= 0 && args[appFlag + 1]
  ? path.resolve(args[appFlag + 1])
  : path.join(repoRoot, "src-tauri", "target", "debug", "bundle", "macos", "Themis.app", "Contents", "MacOS", "themis-native");

const fakeOmp = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const text = (role, value) => ({ role, content: [{ type: "text", text: value }] });
send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576 });
let promptId = null;
let promptMessage = "";
let steerCount = 0;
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
  if (frame.type === "prompt" && frame.message === "Native steer start") {
    promptId = frame.id;
    send({ type: "response", id: frame.id, command: "prompt", success: true, data: { agentInvoked: true } });
    send({ type: "agent_start" });
    send({ type: "message_start", messageId: "u1", message: text("user", frame.message) });
    send({ type: "message_end", messageId: "u1", message: text("user", frame.message) });
    return;
  }
  if (frame.type === "steer") {
    steerCount += 1;
    const id = "s" + steerCount;
    const deliver = () => {
      send({ type: "message_start", messageId: id, message: text("user", frame.message) });
      send({ type: "message_end", messageId: id, message: text("user", frame.message) });
    };
    if (steerCount === 1) deliver();
    send({ type: "response", id: frame.id, command: "steer", success: true, data: {} });
    if (steerCount !== 1) setTimeout(deliver, 400);
    if (steerCount === 2) setTimeout(() => {
      send({ type: "message_start", messageId: "a1", message: assistant });
      send({ type: "message_end", messageId: "a1", message: text("assistant", "NATIVE_STEER_OK") });
      send({ type: "turn_end", message: { ...text("assistant", "NATIVE_STEER_OK"), stopReason: "stop" } });
      send({ type: "agent_end" });
      send({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
    }, 1500);
    return;
  }
  if (frame.type === "prompt" && frame.message.includes("<local-files>")) {
    promptId = frame.id;
    send({ type: "response", id: frame.id, command: "prompt", success: true, data: { agentInvoked: true } });
    send({ type: "agent_start" });
    send({ type: "message_start", messageId: "u1", message: text("user", frame.message) });
    send({ type: "message_end", messageId: "u1", message: text("user", frame.message) });
    setTimeout(() => {
      let answer;
      try {
        answer = "ATTACH_READ " + readFileSync(JSON.parse(/^- (".*")$/mu.exec(frame.message)[1]), "utf8").trim();
      } catch (error) {
        answer = "ATTACH_FAILED " + error.message;
      }
      send({ type: "message_start", messageId: "a1", message: assistant });
      send({ type: "message_end", messageId: "a1", message: text("assistant", answer) });
      send({ type: "turn_end", message: { ...text("assistant", answer), stopReason: "stop" } });
      send({ type: "agent_end" });
      send({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
    }, 2000);
    return;
  }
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
const tempDir = await mkdtemp(path.join(os.tmpdir(), "themis-native-smoke-"));
if (!realStart) {
  fakeOmpPath = path.join(tempDir, "fake-omp");
  await writeFile(fakeOmpPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeOmpPath + ".mjs")} "$@"\n`);
  await writeFile(fakeOmpPath + ".mjs", fakeOmp);
  await chmod(fakeOmpPath, 0o755);
}


const smokePage = `<!doctype html><html><head><meta charset="utf-8"><title>Themis Smoke Page</title>
<style>body{font:16px sans-serif;margin:24px;background:#f4f0e6}#name{width:220px;height:32px}#go{height:32px}</style></head>
<body><h1>Themis smoke</h1><input id="name" autocomplete="off"><button id="go" onclick="document.body.dataset.clicked='yes'">Go</button></body></html>`;

function openCdp(port) {
  const socket = net.connect(port, "127.0.0.1");
  socket.setNoDelay(true);
  let buffer = Buffer.alloc(0);
  let nextId = 1;
  const pending = new Map();
  const events = [];
  let closed = false;
  const closedPromise = new Promise((resolve) => socket.on("close", () => { closed = true; resolve(); }));
  socket.on("error", () => undefined);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    let index;
    while ((index = buffer.indexOf(0)) >= 0) {
      const frame = buffer.subarray(0, index).toString("utf8");
      buffer = buffer.subarray(index + 1);
      let message;
      try { message = JSON.parse(frame); } catch { continue; }
      if (typeof message.id === "number" && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else resolve(message.result);
      } else {
        events.push(message);
      }
    }
  });
  socket.on("close", () => {
    for (const { reject } of pending.values()) reject(new Error("connection closed"));
    pending.clear();
  });
  const connected = new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    connected,
    closedPromise,
    events,
    isClosed: () => closed,
    hello(secret) {
      socket.write(JSON.stringify({ secret }) + "\0");
    },
    call(method, params = {}, sessionId) {
      const id = nextId++;
      const frame = { id, method, params, ...(sessionId ? { sessionId } : {}) };
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.write(JSON.stringify(frame) + "\0");
      });
    },
    close() { socket.destroy(); },
  };
}

async function runCdpClient(port, secret) {
  const steps = {};
  const bad = openCdp(port);
  await bad.connected;
  bad.hello("wrong-secret");
  const badClosed = await Promise.race([
    bad.closedPromise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  bad.close();
  if (!badClosed) throw new Error("connection with a wrong secret stayed open");
  steps.wrongSecretRejected = true;

  const cdp = openCdp(port);
  await cdp.connected;
  cdp.hello(secret);
  const targets = await cdp.call("Target.getTargets");
  const target = targets.targetInfos?.[0];
  if (!target) throw new Error("no target: " + JSON.stringify(targets));
  steps.target = { type: target.type, url: target.url, title: target.title };
  const { sessionId } = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  if (typeof sessionId !== "string") throw new Error("attach returned no sessionId");
  const title = await cdp.call("Runtime.evaluate", { expression: "document.title", returnByValue: true }, sessionId);
  steps.title = title.result?.value;
  if (steps.title !== "Themis Smoke Page") throw new Error("Runtime.evaluate title mismatch: " + JSON.stringify(title));
  const asyncValue = await cdp.call("Runtime.evaluate", { expression: "Promise.resolve(6 * 7)", awaitPromise: true, returnByValue: true }, sessionId);
  steps.awaitPromise = asyncValue.result?.value;
  const doc = await cdp.call("DOM.getDocument", {}, sessionId);
  const found = await cdp.call("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: "#name" }, sessionId);
  const nodeId = found.nodeIds?.[0];
  if (!nodeId) throw new Error("DOM.querySelectorAll found nothing: " + JSON.stringify(found));
  const box = await cdp.call("DOM.getBoxModel", { nodeId }, sessionId);
  const quad = box.model?.content;
  if (!Array.isArray(quad) || quad.length < 8) throw new Error("bad box model: " + JSON.stringify(box));
  const x = (quad[0] + quad[4]) / 2;
  const y = (quad[1] + quad[5]) / 2;
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
  await cdp.call("Input.insertText", { text: "themis" }, sessionId);
  const typed = await cdp.call("Runtime.evaluate", { expression: "document.querySelector('#name').value", returnByValue: true }, sessionId);
  steps.typed = typed.result?.value;
  if (steps.typed !== "themis") throw new Error("Input.insertText value mismatch: " + JSON.stringify(typed));
  const button = await cdp.call("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: "#go" }, sessionId);
  const buttonBox = await cdp.call("DOM.getBoxModel", { nodeId: button.nodeIds[0] }, sessionId);
  const bq = buttonBox.model.content;
  const bx = (bq[0] + bq[4]) / 2;
  const by = (bq[1] + bq[5]) / 2;
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x: bx, y: by, button: "left", clickCount: 1 }, sessionId);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: bx, y: by, button: "left", clickCount: 1 }, sessionId);
  const clicked = await cdp.call("Runtime.evaluate", { expression: "document.body.dataset.clicked || ''", returnByValue: true }, sessionId);
  steps.clicked = clicked.result?.value;
  if (steps.clicked !== "yes") throw new Error("click did not reach the button: " + JSON.stringify(clicked));
  const shot = await cdp.call("Page.captureScreenshot", { format: "png" }, sessionId);
  steps.screenshotBytes = typeof shot.data === "string" ? shot.data.length : 0;
  if (steps.screenshotBytes < 2000) throw new Error("Page.captureScreenshot returned too little data");
  const unsupported = await cdp.call("Network.enable", {}, sessionId).then(() => "accepted", (error) => error.code);
  steps.unsupportedCode = unsupported;

  const help = await cdp.call("Themis.requestHelp", { reason: "Smoke sign in", kind: "sign-in" });
  steps.help = help;
  const blocked = await cdp.call("Runtime.evaluate", { expression: "1", returnByValue: true }, sessionId).then(() => "allowed", (error) => error.code);
  steps.blockedWhileHelp = blocked;
  const statuses = [];
  let status = help;
  for (let attempt = 0; attempt < 6 && status.state !== "ended"; attempt += 1) {
    status = await cdp.call("Themis.helpStatus", { requestId: help.requestId, waitMs: 20000 });
    statuses.push({ state: status.state, control: status.control, outcome: status.outcome });
  }
  steps.statuses = statuses;
  if (status.state !== "ended" || status.outcome !== "handed-back") throw new Error("help request did not end as handed-back: " + JSON.stringify(status));
  const reattach = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const again = await cdp.call("Runtime.evaluate", { expression: "document.querySelector('#name').value", returnByValue: true }, reattach.sessionId);
  steps.afterHandBack = again.result?.value;
  steps.controlEvents = cdp.events.filter((event) => event.method === "Themis.controlChanged").map((event) => event.params?.control);
  return { cdp, steps };
}

function parseReport(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" ? parsed : { status: "fail", detail: "invalid report" };
  } catch {
    return { status: "fail", detail: `invalid report: ${body.slice(0, 200)}` };
  }
}

const webkitBefore = measure ? await webkitPids() : new Set();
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
    if (measure && child && child.exitCode === null) value = { ...value, memory: await measureApp(child.pid, webkitBefore) };
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((done) => setTimeout(done, 3000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    if (server) server.close();
    resolve({ passed, ...value, output });
  };

  let cdpRun = null;
  let liveCdp = null;
  let grantPort = 0;
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const route = (request.url ?? "").split("?")[0];
      const headers = { "access-control-allow-origin": "*" };
      if (route === "/page") {
        response.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" });
        response.end(smokePage);
        return;
      }
      if (route === "/grant") {
        const grant = JSON.parse(body);
        grantPort = grant.port;
        cdpRun = runCdpClient(grant.port, grant.secret).then(
          ({ cdp, steps }) => { liveCdp = cdp; return { ok: true, steps }; },
          (error) => ({ ok: false, error: String(error && error.stack || error) }),
        );
        response.writeHead(200, { ...headers, "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      if (route === "/cdp-wait") {
        const value = cdpRun ? await cdpRun : { ok: false, error: "no grant" };
        response.writeHead(200, { ...headers, "content-type": "application/json" });
        response.end(JSON.stringify(value));
        return;
      }
      response.writeHead(200, { ...headers, "content-type": "text/plain" });
      response.end("ok");
      const report = parseReport(body);
      if (browserMode && report.status === "pass") {
        const closedOnRevoke = liveCdp
          ? await Promise.race([liveCdp.closedPromise.then(() => true), new Promise((done) => setTimeout(() => done(false), 3000))])
          : false;
        const refused = await new Promise((done) => {
          const probe = net.connect(grantPort, "127.0.0.1");
          probe.once("connect", () => { probe.destroy(); done(false); });
          probe.once("error", () => done(true));
        });
        let detail;
        try { detail = JSON.parse(report.detail); } catch { detail = {}; }
        const cdpOk = detail.cdp?.ok === true;
        const passed = cdpOk && closedOnRevoke && refused && detail.revoked === true;
        void finish(true, { report: { status: passed ? "pass" : "fail", detail: { ...detail, closedOnRevoke, listenerClosedAfterRevoke: refused } } });
        return;
      }
      if (browserMode && cdpRun) {
        const cdp = await Promise.race([cdpRun, new Promise((done) => setTimeout(() => done({ ok: false, error: "cdp client still running" }), 2000))]);
        void finish(true, { report, cdp });
        return;
      }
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
      THEMIS_NATIVE_SMOKE_DATA: tempDir,
      THEMIS_NATIVE_SMOKE_URL: `http://127.0.0.1:${address.port}/report`,
      THEMIS_NATIVE_SMOKE_MODE: browserMode ? "browser" : realStart ? "start" : attachMode ? "attach" : steerMode ?? "chat",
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
    timer = setTimeout(() => void finish(false, { error: "smoke timed out" }), browserMode ? 120000 : 45000);
  });
});

if (tempDir) await rm(tempDir, { recursive: true, force: true });
console.log(JSON.stringify(result, null, 2));
process.exit(result.passed && result.report?.status === "pass" ? 0 : 1);
