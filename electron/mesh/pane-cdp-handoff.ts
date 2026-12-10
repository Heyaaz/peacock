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

/** The longest a `requestHelp` or `helpStatus` call may hold its reply. */
export const HELP_WAIT_MAX_MS = 60_000;
/** A request nobody answers ends this long after it was made. Taken, it never times out. */
export const HELP_RESPONSE_MS = 10 * 60_000;
/** After a decline, asking again is answered with the declined request for this long. */
export const HELP_COOLDOWN_MS = 60_000;
/** The longest reason the window shows, in characters. */
export const HELP_REASON_MAX = 280;
/** The longest page title the window shows with a request, in characters. */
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
  /** The page when the request ended. */
  readonly endPage?: PageInfo;
  /** Ended, and the person took the page again since: the window stops saying how it ended. */
  readonly superseded?: boolean;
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
  /** The page as it was when the hold began: what the agent's target list shows meanwhile. */
  readonly frozen?: PageInfo;
  /** Until then (ms), asking again is answered with the declined request. */
  readonly cooldownUntil?: number;
}

export const INITIAL_HANDOFF: Handoff = { control: "agent", epoch: 0 };

export type HelpPhase = "pending" | "human_control" | "ended";

/** The agent is off the page: it asked and waits, or the person has it. */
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

/** Control characters: a line break or a tab becomes a space. */
function control(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/**
 * Invisible formatting, dropped: bidirectional marks, embeddings, overrides and isolates (which could
 * reorder what is drawn around the text), and zero-width characters (which could hide a word in one).
 */
function invisible(code: number): boolean {
  return (
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** Text from the agent or the page as one plain line of at most `max` characters; anything not a string is "". */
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

/** The agent's reason, as the window shows it. */
export const cleanReason = (raw: unknown): string => cleanLine(raw, HELP_REASON_MAX);

/** The page's title, as the window shows it with a request. */
export const cleanTitle = (raw: unknown): string => cleanLine(raw, HELP_TITLE_MAX);

/** How long a `waitMs` asks to wait, from 0 to `HELP_WAIT_MAX_MS`. */
export function waitOf(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.min(HELP_WAIT_MAX_MS, Math.max(0, Math.round(raw)));
}

function openRequest(handoff: Handoff): HelpRequest | undefined {
  const request = handoff.request;
  return request !== undefined && phaseOf(request) !== "ended" ? request : undefined;
}

/** Ends a request nobody answered in time, on page `page`; anything else comes back as it was. */
export function expire(handoff: Handoff, page: PageInfo, now: number, timing: HandoffTiming): Handoff {
  const request = handoff.request;
  if (handoff.control !== "help_requested" || request === undefined || phaseOf(request) !== "pending") return handoff;
  if (now < request.requestedAt + timing.responseMs) return handoff;
  const { frozen: _frozen, ...rest } = handoff;
  return { ...rest, control: "agent", request: { ...request, outcome: "expired", endedAt: now, endPage: page } };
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
 * An agent asks for help, on page `page` as it is. An open request is joined, whatever this one
 * says. A person already holding the page (taken without being asked) makes the new request start
 * out taken; otherwise, within the cooldown after a decline, the declined request stands. A new
 * request takes the page off the agent at once: the epoch moves and the page is frozen.
 */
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

/**
 * The person takes the page, asked for or not. From a request the page is already held and frozen,
 * so only the request is marked taken (and stops timing out); from the agent the epoch moves and the
 * page is frozen now. An ended request is marked superseded: the window stops saying how it ended.
 */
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

/**
 * What a person does on the page that counts as starting to drive it: a key, a click or a tap. Not a
 * pointer passing over it, and not scrolling: reading the page to decide leaks nothing typed into it,
 * and must leave 거절 on the card. (Electron's `before-input-event` and `input-event` types.)
 */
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

/**
 * A person's input reached the page while the agent waits on them. The agent cannot send input then
 * (its sessions are gone), so it is the person's: they are doing what was asked without pressing
 * 제어하기, and the page becomes theirs as if they had. Left as a request, it would time out and hand
 * the page back to the agent with a half-typed password or a code being entered on it. At any other
 * time input changes nothing.
 */
export function personInput(handoff: Handoff, page: PageInfo, now: number): Handoff {
  return handoff.control === "help_requested" ? takeControl(handoff, page, now) : handoff;
}

/** The person declines the open request, on page `page`; asking again waits out the cooldown. */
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
      ? { request: { ...request, outcome: "handed-back" as const, endedAt: now, endPage: page } }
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
  /** Ended: the page as it was then. */
  readonly url?: string;
  readonly title?: string;
  /** Ended: the agent's sessions were let go when it asked, so it attaches again. */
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
  const page = request.endPage ?? request;
  const ended = { ...base, outcome: request.outcome, url: page.url, title: page.title, reattach: true as const };
  if (request.outcome === "declined") {
    const left = (handoff.cooldownUntil ?? 0) - now;
    return { ...ended, ...(left > 0 ? { retryAfterMs: left } : {}) };
  }
  return ended;
}

/** Whether a reply held for `requestId` may go out: its request moved on from `phase`, or is gone. */
export function movedOn(handoff: Handoff, requestId: string, phase: HelpPhase): boolean {
  const request = handoff.request;
  return request === undefined || request.id !== requestId || phaseOf(request) !== phase;
}

/**
 * The `Peacock.controlChanged` event for one transition. A request is described when it is open or
 * has just ended; the end of a hold (hand-back, decline, timeout) always says the agent may attach
 * again, and on which page.
 */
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
    ...(request.superseded === true ? { superseded: true } : {}),
  };
}
