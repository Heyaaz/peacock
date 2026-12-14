
export const SUGGESTION_TIMEOUT_MS = 30_000;

export type SuggestionState =
  | { kind: "idle" }
  | { kind: "pending"; sessionId: string; requestId: number }
  | { kind: "shown"; sessionId: string; requestId: number; text: string };

export type SuggestionEvent =
  | { type: "request"; sessionId: string; requestId: number }
  | { type: "result"; requestId: number; text: string | null }
  | { type: "expire"; requestId: number }
  | { type: "drop" };

export const IDLE_SUGGESTION: SuggestionState = { kind: "idle" };

export function suggestionReducer(
  state: SuggestionState,
  event: SuggestionEvent,
): SuggestionState {
  switch (event.type) {
    case "request":
      return { kind: "pending", sessionId: event.sessionId, requestId: event.requestId };
    case "result":
      if (state.kind !== "pending" || state.requestId !== event.requestId) return state;
      return event.text === null
        ? IDLE_SUGGESTION
        : { kind: "shown", sessionId: state.sessionId, requestId: state.requestId, text: event.text };
    case "expire":
      return state.kind === "pending" && state.requestId === event.requestId
        ? IDLE_SUGGESTION
        : state;
    case "drop":
      return state.kind === "idle" ? state : IDLE_SUGGESTION;
  }
}

export interface SuggestionContext {
  sessionId: string;
  draftEmpty: boolean;
  hasAttachments: boolean;
  queued: boolean;
  running: boolean;
  popupOpen: boolean;
  readOnly: boolean;
}

export function composerAcceptsSuggestion(context: SuggestionContext): boolean {
  return (
    context.draftEmpty &&
    !context.hasAttachments &&
    !context.queued &&
    !context.running &&
    !context.popupOpen &&
    !context.readOnly
  );
}

export function suggestionObsolete(
  state: SuggestionState,
  context: SuggestionContext,
): boolean {
  return (
    state.kind !== "idle" &&
    (state.sessionId !== context.sessionId || !composerAcceptsSuggestion(context))
  );
}
