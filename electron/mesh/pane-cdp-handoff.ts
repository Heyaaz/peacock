import type {
  BrowserHelpKind,
  BrowserHelpOutcome,
  BrowserHelpRequestView,
  BrowserPaneControl,
} from "../../shared/mesh-ipc.js";

/**
 * HANDING A GRANTED BROWSER PANE TO THE PERSON AND BACK (#242), as pure transitions.
 *
 * An agent that reaches a sign-in or a captcha asks for help with `Peacock.requestHelp`.
 * The request belongs to the grant, not to the connection that made it: an agent's CDP client
 * connects briefly and goes, so a later connection picks the same request up with
 * `Peacock.helpStatus`. There is one open request per grant; asking again joins it.
 *
 *   agent ──requestHelp──▶ help_requested ──take──▶ human_control ──hand back──▶ agent
 *                                │  decline / nobody answers in time           ▲
 *                                └─────────────────────────────────────────────┘
 *
 * The agent is off the page from the moment it asks: a person may type into the page before pressing
 * 제어하기, and nothing of it (a request body, a key event) may reach the agent. So `help_requested`
 * holds the page just as `human_control` does (`holds`); the difference is only that an unanswered
 * request times out. The person can also take the page without being asked. Once they hold it there
 * is no timeout: it goes back to the agent only when they hand it back. Going from the agent to a
 * hold bumps the epoch, which is how the session drops what the agent had started before.
 *
 * Adapted from OpenBot (MIT, CopilotKit/openbot, app/src/components/computer/help-request-card.tsx).
 */

export const HELP_WAIT_MAX_MS = 60_000;
export const HELP_RESPONSE_MS = 10 * 60_000;
export const HELP_COOLDOWN_MS = 60_000;
export const HELP_REASON_MAX = 280;
export const HELP_TITLE_MAX = 200;

export interface HandoffTiming {
  readonly responseMs: number;
  readonly cooldownMs: number;
}

export const DEFAULT_HANDOFF_TIMING: HandoffTiming = {
  responseMs: HELP_RESPONSE_MS,
  cooldownMs: HELP_COOLDOWN_MS,
};

export interface HelpRequest {
  readonly id: string;
  readonly reason: string;
  readonly kind: BrowserHelpKind;
  readonly url: string;
  readonly title: string;
  readonly requestedAt: number;
  readonly acceptedAt?: number;
  readonly endedAt?: number;
  readonly outcome?: BrowserHelpOutcome;
  readonly endPage?: PageInfo;
  readonly superseded?: boolean;
}

export interface PageInfo {
  readonly url: string;
  readonly title: string;
}

export interface Handoff {
  readonly control: BrowserPaneControl;
  readonly epoch: number;
  readonly request?: HelpRequest;
  readonly frozen?: PageInfo;
  readonly cooldownUntil?: number;
}

export const INITIAL_HANDOFF: Handoff = { control: "agent", epoch: 0 };

export type HelpPhase = "pending" | "human_control" | "ended";

export function holds(control: BrowserPaneControl): boolean {
  return control !== "agent";
}

export function phaseOf(request: HelpRequest): HelpPhase {
  if (request.outcome !== undefined) return "ended";
  return request.acceptedAt === undefined ? "pending" : "human_control";
}

const KINDS: readonly BrowserHelpKind[] = ["sign-in", "captcha", "verification", "other"];

export function helpKindOf(raw: unknown): BrowserHelpKind {
  return KINDS.find((kind) => kind === raw) ?? "other";
}

function control(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function invisible(code: number): boolean {
  return (
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

export function cleanLine(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  const flat = [...raw]
    .flatMap((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (invisible(code)) return [];
      return [control(code) ? " " : char];
    })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...flat];
  if (chars.length <= max) return flat;
  return `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

export const cleanReason = (raw: unknown): string => cleanLine(raw, HELP_REASON_MAX);

export const cleanTitle = (raw: unknown): string => cleanLine(raw, HELP_TITLE_MAX);

export function waitOf(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.min(HELP_WAIT_MAX_MS, Math.max(0, Math.round(raw)));
}

function openRequest(handoff: Handoff): HelpRequest | undefined {
  const request = handoff.request;
  return request !== undefined && phaseOf(request) !== "ended" ? request : undefined;
}

export function expire(handoff: Handoff, page: PageInfo, now: number, timing: HandoffTiming): Handoff {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return handoff;
  if (now < request.requestedAt + timing.responseMs) return handoff;
  const { frozen: _frozen, ...rest } = handoff;
  return { ...rest, control: "agent", request: { ...request, outcome: "expired", endedAt: now, endPage: page } };
}

export function expiryDelay(handoff: Handoff, now: number, timing: HandoffTiming): number | undefined {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return undefined;
  return Math.max(0, request.requestedAt + timing.responseMs - now);
}

export interface HelpAsk extends PageInfo {
  readonly id: string;
  readonly reason: string;
  readonly kind: BrowserHelpKind;
}

export function requestHelp(
  handoff: Handoff,
  ask: HelpAsk,
  page: PageInfo,
  now: number,
  timing: HandoffTiming,
): Handoff {
  const current = expire(handoff, page, now, timing);
  if (openRequest(current) !== undefined) return current;
  const request: HelpRequest = {
    id: ask.id,
    reason: ask.reason,
    kind: ask.kind,
    url: ask.url,
    title: ask.title,
    requestedAt: now,
  };
  const { cooldownUntil: _cooldown, ...rest } = current;
  if (current.control === "human_control") return { ...rest, request: { ...request, acceptedAt: now } };
  if (
    current.request?.outcome === "declined" &&
    current.cooldownUntil !== undefined &&
    now < current.cooldownUntil
  ) {
    return current;
  }
  return { ...rest, control: "help_requested", epoch: current.epoch + 1, request, frozen: page };
}

export function takeControl(handoff: Handoff, page: PageInfo, now: number): Handoff {
  const request = handoff.request;
  if (handoff.control === "human_control") return handoff;
  if (handoff.control === "help_requested") {
    const pending = request !== undefined && phaseOf(request) === "pending";
    return {
      ...handoff,
      control: "human_control",
      ...(pending && request ? { request: { ...request, acceptedAt: now } } : {}),
    };
  }
  const ended = request !== undefined && phaseOf(request) === "ended" && request.superseded !== true;
  return {
    ...handoff,
    control: "human_control",
    epoch: handoff.epoch + 1,
    ...(ended && request ? { request: { ...request, superseded: true } } : {}),
    frozen: page,
  };
}

const PERSON_INPUT: ReadonlySet<string> = new Set([
  "rawKeyDown",
  "keyDown",
  "char",
  "mouseDown",
  "contextMenu",
  "pointerDown",
  "touchStart",
  "gestureTap",
]);

export function isPersonInput(type: string): boolean {
  return PERSON_INPUT.has(type);
}

export function personInput(handoff: Handoff, page: PageInfo, now: number): Handoff {
  return handoff.control === "help_requested" ? takeControl(handoff, page, now) : handoff;
}

export function decline(handoff: Handoff, page: PageInfo, now: number, timing: HandoffTiming): Handoff {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return handoff;
  const { frozen: _frozen, ...rest } = handoff;
  return {
    ...rest,
    control: "agent",
    request: { ...request, outcome: "declined", endedAt: now, endPage: page },
    cooldownUntil: now + timing.cooldownMs,
  };
}

export function handBack(handoff: Handoff, page: PageInfo, now: number): Handoff {
  if (handoff.control !== "human_control") return handoff;
  const { frozen: _frozen, ...rest } = handoff;
  const request = handoff.request;
  const taken = request !== undefined && phaseOf(request) === "human_control";
  return {
    ...rest,
    control: "agent",
    ...(taken && request
      ? { request: { ...request, outcome: "handed-back" as const, endedAt: now, endPage: page } }
      : {}),
  };
}

export interface HelpReply {
  readonly requestId: string;
  readonly state: HelpPhase;
  readonly control: BrowserPaneControl;
  readonly outcome?: BrowserHelpOutcome;
  readonly expiresAt?: string;
  readonly url?: string;
  readonly title?: string;
  readonly reattach?: true;
  readonly retryAfterMs?: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function helpReply(
  handoff: Handoff,
  requestId: string,
  now: number,
  timing: HandoffTiming,
): HelpReply | undefined {
  const request = handoff.request;
  if (request === undefined || request.id !== requestId) return undefined;
  const state = phaseOf(request);
  const base = { requestId: request.id, state, control: handoff.control };
  if (state === "pending") return { ...base, expiresAt: iso(request.requestedAt + timing.responseMs) };
  if (state === "human_control" || request.outcome === undefined) return base;
  const page = request.endPage ?? request;
  const ended = { ...base, outcome: request.outcome, url: page.url, title: page.title, reattach: true as const };
  if (request.outcome === "declined") {
    const left = (handoff.cooldownUntil ?? 0) - now;
    return { ...ended, ...(left > 0 ? { retryAfterMs: left } : {}) };
  }
  return ended;
}

export function movedOn(handoff: Handoff, requestId: string, phase: HelpPhase): boolean {
  const request = handoff.request;
  return request === undefined || request.id !== requestId || phaseOf(request) !== phase;
}

export function controlEvent(
  before: Handoff,
  after: Handoff,
  page: PageInfo,
  now: number,
  timing: HandoffTiming,
): Record<string, unknown> {
  const request = after.request;
  const earlier = before.request;
  const fresh =
    request !== undefined &&
    (phaseOf(request) !== "ended" || earlier === undefined || earlier.id !== request.id || phaseOf(earlier) !== "ended");
  const described = fresh && request ? helpReply(after, request.id, now, timing) : undefined;
  const released = holds(before.control) && !holds(after.control);
  return {
    ...(described ?? {}),
    control: after.control,
    ...(released ? { reattach: true, url: page.url, title: page.title } : {}),
  };
}

export function requestView(handoff: Handoff): BrowserHelpRequestView | undefined {
  const request = handoff.request;
  if (request === undefined) return undefined;
  return {
    id: request.id,
    reason: request.reason,
    kind: request.kind,
    url: request.url,
    title: request.title,
    requestedAt: iso(request.requestedAt),
    state: phaseOf(request),
    ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
    ...(request.endedAt !== undefined ? { endedAt: iso(request.endedAt) } : {}),
    ...(request.superseded === true ? { superseded: true } : {}),
  };
}
