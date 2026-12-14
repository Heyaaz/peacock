import { MUX_HEADER_BYTES } from "./mux.js";

export const RELAY_MESSAGE_CAP = 1024 * 1024;
export const MAX_SESSION_SEND_BYTES = RELAY_MESSAGE_CAP - MUX_HEADER_BYTES;
export const MAX_ACTIVE_SESSIONS = 32;
export const MAX_PENDING_SESSIONS = 8;
