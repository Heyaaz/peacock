import { statSync } from "node:fs";
import path from "node:path";
import type {
  CliQuestionAnswer,
  CreateSessionInput,
  FileAttachment,
  ImageAttachment,
  MessageInput,
  QuestionSubmission,
  SessionSurface,
  ToolDecision,
  WorktreePull,
} from "../shared/agent-contract.js";
import { isAgentKindId, normalizeRuntimeKind, parseSessionWorkLink } from "../shared/agent-contract.js";
import { agentSupportsSurface } from "../shared/agent-catalog.js";
import { launchOptions, launchOptionsFault } from "../shared/agent-launch.js";
import { normalizeRulePrefix } from "../shared/command-rules.js";
import { safeBranchName, safeModelPreset } from "../shared/parallel-run.js";
import { checkedPullRequestInput } from "../shared/pull-request.js";
import type { PullRequestInput } from "../shared/pull-request.js";
import type { ModelSettingsChange } from "../shared/model-settings.js";


export function requiredString(value: unknown, label: string): string {
  const hasControlCharacter =
    typeof value === "string" &&
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    });
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 512 ||
    hasControlCharacter
  ) {
    throw new Error(`${label} must be a bounded non-empty string`);
  }
  return value.trim();
}

export function requiredId(value: unknown, label: string): string {
  const id = requiredString(value, label);
  if (id.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) {
    throw new Error(`${label} is invalid`);
  }
  return id;
}

export function attachmentName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 255 ||
    /[\\/\p{Cc}\p{Cf}]/u.test(value)
  )
    throw new Error("Attachment name is invalid");
  return value;
}

export function terminalIsolation(candidate: {
  isolation?: unknown;
  worktreeBranch?: unknown;
  worktreeBranchExisting?: unknown;
  worktreePull?: unknown;
}): Pick<CreateSessionInput, "isolation" | "worktreeBranch"> {
  if (candidate.isolation !== undefined && candidate.isolation !== "workspace" && candidate.isolation !== "worktree")
    throw new Error("Session isolation must be workspace or worktree");
  if (candidate.worktreeBranchExisting !== undefined || candidate.worktreePull !== undefined)
    throw new Error("Only GJC can start a worktree from an existing branch or a pull request");
  if (candidate.isolation !== "worktree") return { isolation: "workspace" };
  if (candidate.worktreeBranch !== undefined && !safeBranchName(candidate.worktreeBranch))
    throw new Error("Session worktree branch is invalid");
  return {
    isolation: "worktree",
    ...(typeof candidate.worktreeBranch === "string" ? { worktreeBranch: candidate.worktreeBranch } : {}),
  };
}

function herdrSessionInput(candidate: Record<string, unknown>): CreateSessionInput {
  const agentKind = candidate.agentKind === undefined ? "shell" : candidate.agentKind;
  if (!isAgentKindId(agentKind) || agentKind === "gjc") throw new Error("Terminal session agent is invalid");
  if (candidate.title !== undefined && typeof candidate.title !== "string") throw new Error("Session title must be a string");
  if (typeof candidate.workspace !== "string" || !path.isAbsolute(candidate.workspace))
    throw new Error("Session workspace must be an absolute directory");
  const isolation = terminalIsolation(candidate);
  if (candidate.surface !== undefined && (typeof candidate.surface !== "string" || !agentSupportsSurface(agentKind, candidate.surface as SessionSurface)))
    throw new Error("Terminal session screen is invalid");
  const fault = launchOptionsFault(agentKind, candidate.launch);
  if (fault) throw new Error(fault);
  const launch = launchOptions(agentKind, candidate.launch);
  try {
    if (!statSync(candidate.workspace).isDirectory()) throw new Error();
  } catch {
    throw new Error("Session workspace must be an existing directory");
  }
  return {
    runtime: "herdr",
    workspace: path.resolve(candidate.workspace),
    ...isolation,
    agentKind,
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(candidate.surface ? { surface: candidate.surface as SessionSurface } : {}),
    ...(launch ? { launch } : {}),
  };
}

function ompRpcSessionInput(candidate: Record<string, unknown>): CreateSessionInput {
  if (candidate.agentKind !== undefined && candidate.agentKind !== "omp") throw new Error("An omp chat runs omp");
  if (candidate.title !== undefined && typeof candidate.title !== "string") throw new Error("Session title must be a string");
  if (typeof candidate.workspace !== "string" || !path.isAbsolute(candidate.workspace))
    throw new Error("Session workspace must be an absolute directory");
  const isolation = terminalIsolation(candidate);
  const fault = launchOptionsFault("omp", candidate.launch);
  if (fault) throw new Error(fault);
  const launch = launchOptions("omp", candidate.launch);
  try {
    if (!statSync(candidate.workspace).isDirectory()) throw new Error();
  } catch {
    throw new Error("Session workspace must be an existing directory");
  }
  return {
    runtime: "omp-rpc",
    workspace: path.resolve(candidate.workspace),
    ...isolation,
    agentKind: "omp",
    surface: "chat",
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(launch ? { launch } : {}),
  };
}

function antigravityAcpSessionInput(candidate: Record<string, unknown>): CreateSessionInput {
  if (candidate.agentKind !== undefined && candidate.agentKind !== "antigravity") throw new Error("An Antigravity chat runs Antigravity");
  if (candidate.title !== undefined && typeof candidate.title !== "string") throw new Error("Session title must be a string");
  if (typeof candidate.workspace !== "string" || !path.isAbsolute(candidate.workspace))
    throw new Error("Session workspace must be an absolute directory");
  const isolation = terminalIsolation(candidate);
  const fault = launchOptionsFault("antigravity", candidate.launch);
  if (fault) throw new Error(fault);
  const launch = launchOptions("antigravity", candidate.launch);
  try {
    if (!statSync(candidate.workspace).isDirectory()) throw new Error();
  } catch {
    throw new Error("Session workspace must be an existing directory");
  }
  return {
    runtime: "antigravity-acp",
    workspace: path.resolve(candidate.workspace),
    ...isolation,
    agentKind: "antigravity",
    surface: "chat",
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(launch ? { launch } : {}),
  };
}

export function createSessionInput(value: unknown): CreateSessionInput {
  if (!value || typeof value !== "object")
    throw new Error("Session input is required");
  const candidate = value as {
    title?: unknown;
    runtime?: unknown;
    workspace?: unknown;
    isolation?: unknown;
    worktreeBranch?: unknown;
    worktreeBranchExisting?: unknown;
    worktreePull?: unknown;
    workLink?: unknown;
    modelPreset?: unknown;
    agentKind?: unknown;
    surface?: unknown;
    launch?: unknown;
  };
  const runtime = normalizeRuntimeKind(candidate.runtime);
  if (runtime === "herdr") return herdrSessionInput(candidate);
  if (runtime === "omp-rpc") return ompRpcSessionInput(candidate);
  if (runtime === "antigravity-acp") return antigravityAcpSessionInput(candidate);
  if (runtime !== "gjc")
    throw new Error("Only GJC, terminal (herdr), omp chat and Antigravity chat sessions can be created through this bridge");
  if (candidate.title !== undefined && typeof candidate.title !== "string") {
    throw new Error("Session title must be a string");
  }
  if (
    typeof candidate.workspace !== "string" ||
    !path.isAbsolute(candidate.workspace)
  ) {
    throw new Error("Session workspace must be an absolute directory");
  }
  if (
    candidate.isolation !== "workspace" &&
    candidate.isolation !== "worktree"
  ) {
    throw new Error("Session isolation must be workspace or worktree");
  }
  if (
    candidate.worktreeBranch !== undefined &&
    (typeof candidate.worktreeBranch !== "string" ||
      candidate.worktreeBranch.length === 0 ||
      candidate.worktreeBranch.length > 256 ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/.test(
        candidate.worktreeBranch,
      ) ||
      candidate.worktreeBranch.includes("..") ||
      candidate.worktreeBranch.includes("//") ||
      candidate.worktreeBranch.includes("@{"))
  ) {
    throw new Error("Session worktree branch is invalid");
  }
  if (
    candidate.worktreeBranchExisting !== undefined &&
    (candidate.worktreeBranchExisting !== true ||
      candidate.isolation !== "worktree" ||
      candidate.worktreeBranch === undefined)
  )
    throw new Error("Only a named worktree branch can be required to exist");
  const worktreePull =
    candidate.worktreePull === undefined ? undefined : parseWorktreePull(candidate.worktreePull);
  if (
    candidate.worktreePull !== undefined &&
    (!worktreePull ||
      candidate.isolation !== "worktree" ||
      candidate.worktreeBranch === undefined ||
      candidate.worktreeBranchExisting !== undefined)
  )
    throw new Error("Only a named new worktree branch can be fetched from a pull request head");
  const workLink =
    candidate.workLink === undefined
      ? undefined
      : parseSessionWorkLink(candidate.workLink);
  if (candidate.workLink !== undefined && !workLink)
    throw new Error("Session work link is invalid");
  if (candidate.modelPreset !== undefined && !safeModelPreset(candidate.modelPreset))
    throw new Error("Session model preset is invalid");
  try {
    if (!statSync(candidate.workspace).isDirectory()) throw new Error();
  } catch {
    throw new Error("Session workspace must be an existing directory");
  }
  return {
    runtime: "gjc",
    workspace: path.resolve(candidate.workspace),
    isolation: candidate.isolation,
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(candidate.worktreeBranch !== undefined
      ? { worktreeBranch: candidate.worktreeBranch }
      : {}),
    ...(candidate.worktreeBranchExisting ? { worktreeBranchExisting: true } : {}),
    ...(worktreePull ? { worktreePull } : {}),
    ...(workLink ? { workLink } : {}),
    ...(typeof candidate.modelPreset === "string"
      ? { modelPreset: candidate.modelPreset.trim() }
      : {}),
  };
}

function parseWorktreePull(value: unknown): WorktreePull | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { remote, number } = value as { remote?: unknown; number?: unknown };
  if (
    typeof remote !== "string" ||
    remote.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(remote) ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    return undefined;
  return { remote, number };
}

export function imageAttachment(value: unknown): ImageAttachment {
  if (!value || typeof value !== "object")
    throw new Error("Image attachment must be an object");
  const candidate = value as Partial<ImageAttachment>;
  if (typeof candidate.id !== "string" || !candidate.id)
    throw new Error("Image ID is required");
  const name = attachmentName(candidate.name);
  if (candidate.token !== undefined && (typeof candidate.token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(candidate.token)))
    throw new Error("Invalid attachment token");
  if (
    typeof candidate.mimeType !== "string" ||
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
      candidate.mimeType,
    )
  ) {
    throw new Error("Unsupported image type");
  }
  if (Object.prototype.hasOwnProperty.call(candidate, "path")) throw new Error("Attachment path is not allowed");
  if (
    candidate.data !== undefined && (typeof candidate.data !== "string" || candidate.data.length > 14_000_000)
  ) {
    throw new Error("Image data is missing or exceeds the 10 MB limit");
  }
  if (candidate.token === undefined && (!candidate.data || candidate.data.length === 0)) throw new Error("Image data is required");
  return {
    id: candidate.id,
    name,
    mimeType: candidate.mimeType,
    ...(candidate.token !== undefined ? { token: candidate.token } : {}),
    data: candidate.data ?? "",
  };
}

export function messageInput(value: unknown): MessageInput {
  if (!value || typeof value !== "object")
    throw new Error("Message input is required");
  const candidate = value as {
    text?: unknown;
    images?: unknown;
    files?: unknown;
  };
  if (typeof candidate.text !== "string")
    throw new Error("Message text must be a string");
  if (!Array.isArray(candidate.images) || candidate.images.length > 6)
    throw new Error("Attach at most 6 images per message");
  const images = candidate.images.map(imageAttachment);
  if (candidate.files !== undefined && !Array.isArray(candidate.files))
    throw new Error("Files must be an array");
  if (Array.isArray(candidate.files) && candidate.files.length > 5)
    throw new Error("Attach at most 5 files per message");
  const files = (candidate.files ?? []).map((value): FileAttachment => {
    if (!value || typeof value !== "object")
      throw new Error("File attachment must be an object");
    const file = value as Partial<FileAttachment>;
    if (
      typeof file.id !== "string" ||
      !file.id ||
      typeof file.mimeType !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}$/.test(
        file.mimeType,
      ) ||
      Object.prototype.hasOwnProperty.call(file, "path") ||
      typeof file.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(file.token) ||
      typeof file.size !== "number" ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    )
      throw new Error("Invalid file attachment");
    return {
      id: file.id,
      name: attachmentName(file.name),
      mimeType: file.mimeType,
      size: file.size,
      token: file.token,
    };
  });
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0) + images.reduce((sum, image) => sum + Math.ceil(image.data.length * 3 / 4), 0);
  if (files.some((file) => file.size > 25 * 1024 * 1024) || totalBytes > 50 * 1024 * 1024)
    throw new Error("Attachment size limit exceeded");
  if (!candidate.text.trim() && images.length === 0 && files.length === 0)
    throw new Error("Message text or an attachment is required");
  return { text: candidate.text, images, files };
}

const QUESTION_IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u;

function optionalQuestionText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 8_000)
    throw new Error(`${label} is invalid`);
  return value;
}

export function questionSubmission(value: unknown): QuestionSubmission {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Question answer is required");
  const record = value as { selected?: unknown; custom?: unknown; clarify?: unknown; cli?: unknown };
  if (
    !Array.isArray(record.selected) ||
    record.selected.length > 32 ||
    record.selected.some((item) => typeof item !== "string" || item.length > 500)
  )
    throw new Error("Question selection is invalid");
  const custom = optionalQuestionText(record.custom, "Custom answer");
  const clarify = optionalQuestionText(record.clarify, "Clarification");
  if (record.cli !== undefined) {
    if (record.selected.length || custom !== undefined || clarify !== undefined ||
        !record.cli || typeof record.cli !== "object" || Array.isArray(record.cli))
      throw new Error("CLI question answer is invalid");
    const cli = record.cli as Record<string, unknown>;
    if (Object.keys(cli).length !== 2 || !Object.hasOwn(cli, "requestId") || !Object.hasOwn(cli, "answer") || typeof cli.requestId !== "string" ||
        !cli.requestId.trim() || cli.requestId.length > 512 ||
        !cli.answer || typeof cli.answer !== "object" || Array.isArray(cli.answer))
      throw new Error("CLI question answer is invalid");
    const input = cli.answer as Record<string, unknown>;
    if (Object.keys(input).length !== 2 || !Object.hasOwn(input, "kind"))
      throw new Error("CLI question answer is invalid");
    let answer: CliQuestionAnswer;
    if (input.kind === "value" && Object.hasOwn(input, "value") &&
        typeof input.value === "string" && input.value.length <= 8_000) {
      answer = { kind: "value", value: input.value };
    } else if (input.kind === "control" && Object.hasOwn(input, "controlId") &&
        typeof input.controlId === "string" && input.controlId.length > 0 && input.controlId.length <= 512) {
      answer = { kind: "control", controlId: input.controlId };
    } else {
      throw new Error("CLI question answer is invalid");
    }
    return { selected: [], cli: { requestId: cli.requestId, answer } };
  }
  return {
    selected: record.selected.map((item) => item.trim()).filter(Boolean),
    ...(custom !== undefined ? { custom } : {}),
    ...(clarify !== undefined ? { clarify } : {}),
  };
}

export function questionIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !QUESTION_IDEMPOTENCY_KEY.test(value))
    throw new Error("Question idempotency key is invalid");
  return value;
}

export function toolDecision(value: unknown): ToolDecision {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Tool decision must be an object");
  const optionId = (value as { optionId?: unknown }).optionId;
  if (
    typeof optionId !== "string" ||
    !optionId.trim() ||
    optionId.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(optionId)
  ) {
    throw new Error("Tool decision optionId is invalid");
  }
  const comment = (value as { comment?: unknown }).comment;
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 4096))
    throw new Error("Tool decision comment is invalid");
  const trimmed = typeof comment === "string" ? comment.trim() : "";
  const rule = (value as { rule?: unknown }).rule;
  let prefix: string | undefined;
  if (rule !== undefined) {
    const candidate = rule && typeof rule === "object" ? (rule as { prefix?: unknown }).prefix : undefined;
    prefix = typeof candidate === "string" ? normalizeRulePrefix(candidate) : undefined;
    if (!prefix) throw new Error("Tool decision rule prefix is invalid");
  }
  return {
    optionId: optionId.trim(),
    ...(trimmed ? { comment: trimmed } : {}),
    ...(prefix ? { rule: { prefix } } : {}),
  };
}

export function pullRequestInput(value: unknown): PullRequestInput {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Pull request must be an object");
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate))
    if (key !== "title" && key !== "body")
      throw new Error("Pull request contains an unknown field");
  if (typeof candidate.title !== "string" || typeof candidate.body !== "string")
    throw new Error("Pull request title and body must be strings");
  return checkedPullRequestInput({ title: candidate.title, body: candidate.body });
}

const MODEL_ROLE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const MODEL_PRESET_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const MODEL_THINKING = /^[a-z]{2,16}$/u;

function modelRoleId(value: unknown): string {
  const role = requiredString(value, "Model role");
  if (!MODEL_ROLE_ID.test(role)) throw new Error("Model role is invalid");
  return role;
}

function modelSelectorList(value: unknown, label: string, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label} must be a list of at most ${max} models`);
  return value.map((entry) => requiredString(entry, "Model"));
}

export function modelSettingsChange(value: unknown): ModelSettingsChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Model settings change must be an object");
  const candidate = value as Record<string, unknown>;
  const only = (...keys: string[]): void => {
    for (const key of Object.keys(candidate)) if (key !== "type" && !keys.includes(key)) throw new Error("Model settings change contains an unknown field");
  };
  switch (candidate.type) {
    case "role": {
      only("role", "model", "thinking");
      const thinking = candidate.thinking;
      if (thinking !== undefined && thinking !== null && (typeof thinking !== "string" || !MODEL_THINKING.test(thinking)))
        throw new Error("Thinking level is invalid");
      return {
        type: "role",
        role: modelRoleId(candidate.role),
        model: candidate.model === null ? null : requiredString(candidate.model, "Model"),
        ...(thinking === undefined ? {} : { thinking }),
      };
    }
    case "fallbacks":
      only("role", "chain");
      return { type: "fallbacks", role: modelRoleId(candidate.role), chain: modelSelectorList(candidate.chain, "Fallback chain", 16) };
    case "cycle": {
      only("order");
      if (!Array.isArray(candidate.order) || candidate.order.length > 32) throw new Error("Model cycle must be a list of at most 32 roles");
      return { type: "cycle", order: candidate.order.map(modelRoleId) };
    }
    case "compaction": {
      only("model", "tokens");
      const tokens = candidate.tokens;
      if (tokens !== null && (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 1_000_000_000))
        throw new Error("Compaction tokens must be a positive whole number or null");
      return { type: "compaction", model: requiredString(candidate.model, "Model"), tokens };
    }
    case "save-preset":
    case "apply-preset": {
      only("name");
      const name = requiredString(candidate.name, "Preset name");
      if (!MODEL_PRESET_NAME.test(name)) throw new Error("Preset name is invalid");
      return { type: candidate.type, name };
    }
    default:
      throw new Error("Unknown model settings change");
  }
}

export function gitPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200)
    throw new Error("Git paths must be a non-empty bounded array");
  return value.map((entry) => {
    if (
      typeof entry !== "string" ||
      !entry ||
      entry.length > 1024 ||
      path.isAbsolute(entry) ||
      entry.includes("\0")
    ) {
      throw new Error("Git path must be a safe repository-relative path");
    }
    return entry;
  });
}
