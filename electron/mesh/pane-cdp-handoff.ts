import type {
  BrowserHelpKind,
  BrowserHelpOutcome,
  BrowserHelpRequestView,
  BrowserPaneControl,
} from "../../shared/mesh-ipc.js";

/**
 * HANDING A GRANTED BROWSER PANE TO THE PERSON AND BACK (#242), as pure transitions.
 *
 * An agent that reaches a sign-in, a captcha or a passkey asks for help with `Peacock.requestHelp`.
 * The request belongs to the grant, not to the connection that made it: an agent's CDP client
 * connects briefly and goes, so a later connection picks the same request up with
 * `Peacock.helpStatus`. There is one open request per grant; asking again joins it.
 *
 *   agent ──requestHelp──▶ help_requested ──take──▶ human_control ──hand back──▶ agent
 *                                │  decline / nobody answers in time           ▲
 *                                └─────────────────────────────────────────────┘
 *
 * The person can also take the page without being asked. Once they hold it there is no timeout:
 * it goes back to the agent only when they hand it back. Taking it bumps the epoch, which is how
 * the session drops what the agent had started before.
 *
 * Adapted from OpenBot (MIT, CopilotKit/openbot, app/src/components/computer/help-request-card.tsx).
 */

/** The longest a `requestHelp` or `helpStatus` call may hold its reply. */
export const HELP_WAIT_MAX_MS = 60_000;
/** A request nobody answers ends this long after it was made. Taken, it never times out. */
export const HELP_RESPONSE_MS = 10 * 60_000;
/** After a decline, asking again is answered with the declined request for this long. */
export const HELP_COOLDOWN_MS = 60_000;
/** The longest reason the window shows, in characters. */
export const HELP_REASON_MAX = 280;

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
  /** The page as the person handed it back. */
  readonly handedBack?: PageInfo;
}

export interface PageInfo {
  readonly url: string;
  readonly title: string;
}

export interface Handoff {
  readonly control: BrowserPaneControl;
  /** Bumped each time a person takes the page: what the agent started before it is dropped. */
  readonly epoch: number;
  /** The open request, or the one that ended last. */
  readonly request?: HelpRequest;
  /** The page as it was when the person took it: what the agent's target list shows meanwhile. */
  readonly frozen?: PageInfo;
  /** Until then (ms), asking again is answered with the declined request. */
  readonly cooldownUntil?: number;
}

export const INITIAL_HANDOFF: Handoff = { control: "agent", epoch: 0 };

export type HelpPhase = "pending" | "human_control" | "ended";

export function phaseOf(request: HelpRequest): HelpPhase {
  if (request.outcome !== undefined) return "ended";
  return request.acceptedAt === undefined ? "pending" : "human_control";
}

const KINDS: readonly BrowserHelpKind[] = ["sign-in", "captcha", "verification", "other"];

export function helpKindOf(raw: unknown): BrowserHelpKind {
  return KINDS.find((kind) => kind === raw) ?? "other";
}

/** Control characters and bidirectional overrides: a reason cannot break its line or reorder what is around it. */
function unsafe(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** The agent's reason as one plain line of at most `HELP_REASON_MAX` characters; anything not a string is "". */
export function cleanReason(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const flat = [...raw]
    .map((char) => (unsafe(char.codePointAt(0) ?? 0) ? " " : char))
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...flat];
  if (chars.length <= HELP_REASON_MAX) return flat;
  return `${chars.slice(0, HELP_REASON_MAX - 1).join("").trimEnd()}…`;
}

/** How long a `waitMs` asks to wait, from 0 to `HELP_WAIT_MAX_MS`. */
export function waitOf(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.min(HELP_WAIT_MAX_MS, Math.max(0, Math.round(raw)));
}

function openRequest(handoff: Handoff): HelpRequest | undefined {
  const request = handoff.request;
  return request !== undefined && phaseOf(request) !== "ended" ? request : undefined;
}

/** Ends a request nobody answered in time; anything else comes back as it was. */
export function expire(handoff: Handoff, now: number, timing: HandoffTiming): Handoff {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return handoff;
  if (now < request.requestedAt + timing.responseMs) return handoff;
  return { ...handoff, control: "agent", request: { ...request, outcome: "expired", endedAt: now } };
}

/** How long until the open request times out; undefined when nothing is waiting on an answer. */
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

/**
 * An agent asks for help. An open request is joined, whatever this one says; within the cooldown
 * after a decline the declined request stands. A person already holding the page (taken without
 * being asked) makes the new request start out taken.
 */
export function requestHelp(handoff: Handoff, ask: HelpAsk, now: number, timing: HandoffTiming): Handoff {
  const current = expire(handoff, now, timing);
  if (openRequest(current) !== undefined) return current;
  if (
    current.request?.outcome === "declined" &&
    current.cooldownUntil !== undefined &&
    now < current.cooldownUntil
  ) {
    return current;
  }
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
  return { ...rest, control: "help_requested", request };
}

/** The person takes the page, asked for or not. */
export function takeControl(handoff: Handoff, page: PageInfo, now: number): Handoff {
  if (handoff.control === "human_control") return handoff;
  const pending = handoff.request !== undefined && phaseOf(handoff.request) === "pending";
  return {
    ...handoff,
    control: "human_control",
    epoch: handoff.epoch + 1,
    ...(pending && handoff.request ? { request: { ...handoff.request, acceptedAt: now } } : {}),
    frozen: page,
  };
}

/** The person declines the open request; asking again waits out the cooldown. */
export function decline(handoff: Handoff, now: number, timing: HandoffTiming): Handoff {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return handoff;
  return {
    ...handoff,
    control: "agent",
    request: { ...request, outcome: "declined", endedAt: now },
    cooldownUntil: now + timing.cooldownMs,
  };
}

/** The person hands the page back; a request they took for ends as handed back, on the page as it is now. */
export function handBack(handoff: Handoff, page: PageInfo, now: number): Handoff {
  if (handoff.control !== "human_control") return handoff;
  const { frozen: _frozen, ...rest } = handoff;
  const request = handoff.request;
  const taken = request !== undefined && phaseOf(request) === "human_control";
  return {
    ...rest,
    control: "agent",
    ...(taken && request
      ? { request: { ...request, outcome: "handed-back" as const, endedAt: now, handedBack: page } }
      : {}),
  };
}

/** What `Peacock.requestHelp` and `Peacock.helpStatus` answer about one request. */
export interface HelpReply {
  readonly requestId: string;
  readonly state: HelpPhase;
  readonly control: BrowserPaneControl;
  readonly outcome?: BrowserHelpOutcome;
  /** When an unanswered request times out. */
  readonly expiresAt?: string;
  /** The page as it was handed back. */
  readonly url?: string;
  readonly title?: string;
  /** Handed back: the agent's sessions were let go, so it attaches again. */
  readonly reattach?: true;
  /** Declined: asking again before this is answered with the same decline. */
  readonly retryAfterMs?: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The agent's view of request `requestId`, or undefined when it is not this grant's request. */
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
  if (request.outcome === "handed-back") {
    const page = request.handedBack ?? request;
    return { ...base, outcome: request.outcome, url: page.url, title: page.title, reattach: true };
  }
  if (request.outcome === "declined") {
    const left = (handoff.cooldownUntil ?? 0) - now;
    return { ...base, outcome: request.outcome, ...(left > 0 ? { retryAfterMs: left } : {}) };
  }
  return { ...base, outcome: request.outcome };
}

/** Whether a reply held for `requestId` may go out: its request moved on from `phase`, or is gone. */
export function movedOn(handoff: Handoff, requestId: string, phase: HelpPhase): boolean {
  const request = handoff.request;
  return request === undefined || request.id !== requestId || phaseOf(request) !== phase;
}

/**
 * The `Peacock.controlChanged` event for one transition. A request is described when it changed or
 * is still open; a hand-back always says the agent may attach again, and on which page.
 */
export function controlEvent(
  before: Handoff,
  after: Handoff,
  page: PageInfo,
  now: number,
  timing: HandoffTiming,
): Record<string, unknown> {
  const request = after.request;
  const described =
    request !== undefined && (request !== before.request || phaseOf(request) !== "ended")
      ? helpReply(after, request.id, now, timing)
      : undefined;
  const released = before.control === "human_control" && after.control === "agent";
  return {
    ...(described ?? {}),
    control: after.control,
    ...(released ? { reattach: true, url: page.url, title: page.title } : {}),
  };
}

/** The request as the window shows it. */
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
  };
}
