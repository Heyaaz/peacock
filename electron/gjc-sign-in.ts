import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { SignInMethod } from "../shared/onboarding.js";
import {
  SignInOutputParser,
  signInFailureMessage,
  type SignInEvent,
} from "../shared/gjc-signin-parser.js";

export { SignInOutputParser, signInFailureMessage, type SignInEvent };

const PROMPT_SETTLE_MS = 150;

export type SpawnSignIn = (
  executable: string,
  args: string[],
  env: Record<string, string>,
) => ChildProcessWithoutNullStreams;

export interface SignInOptions {
  executable: string;
  provider: string;
  method: SignInMethod;
  env: Record<string, string>;
  onEvent: (event: SignInEvent) => void;
  spawn?: SpawnSignIn;
}

export class GjcSignIn {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly parser = new SignInOutputParser();
  private settleTimer: NodeJS.Timeout | undefined;
  private cancelled = false;
  readonly finished: Promise<void>;

  constructor(options: SignInOptions) {
    const spawnSignIn: SpawnSignIn =
      options.spawn ??
      ((executable, args, env) =>
        spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"] }));
    this.child = spawnSignIn(
      options.executable,
      ["auth-broker", "login", options.provider],
      options.env,
    );
    const emit = (events: SignInEvent[]): void => events.forEach(options.onEvent);
    let diagnostics = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      emit(this.parser.push(chunk));
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => emit(this.parser.settle()), PROMPT_SETTLE_MS);
    });
    this.child.stderr.on("data", (chunk: string) => {
      diagnostics = `${diagnostics}${chunk}`.slice(-4_000);
    });
    this.finished = new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("close", (code) => {
        clearTimeout(this.settleTimer);
        emit(this.parser.end());
        if (this.cancelled) reject(new Error("Sign-in cancelled"));
        else if (code === 0) resolve();
        else
          reject(
            new Error(
              signInFailureMessage(diagnostics, options.method) ??
                `GJC sign-in exited with code ${code}`,
            ),
          );
      });
    });
  }

  answer(text: string): void {
    this.child.stdin.write(`${text}\n`);
  }

  cancel(): void {
    this.cancelled = true;
    this.child.kill("SIGTERM");
  }
}
