import type { AgentConfigOption } from "./agent-contract.js";

/**
 * What a phone may do to sessions besides talking to them (design M5), shared by the host and
 * the remote client so both read the same limits.
 *
 * The operations themselves are named in remote-protocol.ts with the rest; this file holds the
 * shapes and rules they carry.
 */

/** A folder a phone may start a new session in: one of this Mac's local project roots. */
export interface RemoteSessionRoot {
  /** The real path of the root, as the host resolved it; a new session starts exactly here. */
  root: string;
  /** The folder's name, for the picker. */
  name: string;
}

/** The longest session title a phone may set, in characters; a longer one is cut. */
export const REMOTE_SESSION_TITLE_LIMIT = 120;

/** The settings a phone may change on a session: its model and its effort, never its mode. */
export type RemoteConfigKind = "model" | "effort";

/**
 * Which phone-changeable setting an option is, if any.
 *
 * The category decides when a runtime gives one (GJC, omp and Antigravity do), so a mode that
 * happens to be called `model` stays a mode; an option without a category goes by its id, as the
 * composer reads it. Only a list of choices qualifies: a switch is no model or effort.
 */
export function remoteConfigKind(
  option: Pick<AgentConfigOption, "id" | "category" | "type">,
): RemoteConfigKind | undefined {
  if (option.type !== "select") return undefined;
  if (option.category !== undefined) {
    if (option.category === "model") return "model";
    if (option.category === "thought_level") return "effort";
    return undefined;
  }
  if (option.id === "model") return "model";
  if (option.id === "thinking") return "effort";
  return undefined;
}

/** The options of a session a phone is offered: its model and effort lists, nothing else. */
export function remoteConfigOptions(
  options: readonly AgentConfigOption[],
): AgentConfigOption[] {
  return options.filter((option) => remoteConfigKind(option) !== undefined);
}
