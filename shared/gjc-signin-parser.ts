import type { SignInMethod } from "./onboarding.js";

export type SignInEvent =
  | { type: "open-url"; url: string; instructions?: string }
  | { type: "prompt"; message: string };

const OPEN_URL_HEADER = "Open this URL in your browser:";

export class SignInOutputParser {
  private buffer = "";
  private expectingUrl = false;
  private openUrl: { url: string; instructions: string[] } | undefined;

  push(chunk: string): SignInEvent[] {
    this.buffer += chunk;
    const events: SignInEvent[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newline + 1);
      events.push(...this.line(line));
      newline = this.buffer.indexOf("\n");
    }
    return events;
  }

  settle(): SignInEvent[] {
    const pending = this.buffer.trim();
    if (!/:$/u.test(pending)) return [];
    this.buffer = "";
    return [...this.flushOpenUrl(), { type: "prompt", message: pending.replace(/:+$/u, "") }];
  }

  end(): SignInEvent[] {
    return this.flushOpenUrl();
  }

  private line(line: string): SignInEvent[] {
    const text = line.trim();
    if (text === OPEN_URL_HEADER) {
      const previous = this.flushOpenUrl();
      this.expectingUrl = true;
      return previous;
    }
    if (this.expectingUrl) {
      if (!text) return [];
      this.expectingUrl = false;
      if (/^https:\/\/\S+$/u.test(text)) this.openUrl = { url: text, instructions: [] };
      return [];
    }
    if (this.openUrl) {
      if (text) {
        this.openUrl.instructions.push(text);
        return [];
      }
      return this.flushOpenUrl();
    }
    return [];
  }

  private flushOpenUrl(): SignInEvent[] {
    const open = this.openUrl;
    this.openUrl = undefined;
    if (!open) return [];
    const instructions = open.instructions.join("\n");
    return [{ type: "open-url", url: open.url, ...(instructions ? { instructions } : {}) }];
  }
}

const REJECTED_API_KEY = /\b401\b|incorrect|expired|invalid api key/iu;
const UNCAUGHT_PREFIX = /^\[Uncaught Exception\]\s*/u;
const ERROR_LINE = /^\w*Error:/u;

export function signInFailureMessage(diagnostics: string, method: SignInMethod): string | undefined {
  const lines = diagnostics
    .split("\n")
    .map((line) => line.trim().replace(UNCAUGHT_PREFIX, ""))
    .filter((line) => line && !line.startsWith("at ") && !line.startsWith("crash recorded at"));
  const reason = lines.find((line) => ERROR_LINE.test(line)) ?? lines.at(-1);
  if (reason && method === "api-key" && REJECTED_API_KEY.test(reason))
    return "API 키가 맞지 않습니다. 키를 다시 확인해 주세요.";
  return reason?.replace(/^Error:\s*/u, "");
}
