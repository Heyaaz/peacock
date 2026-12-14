export type Unsubscribe = () => void;

export interface ByteLink {
  send(bytes: Uint8Array): void;
  onData(listener: (bytes: Uint8Array) => void): Unsubscribe;
  onClose(listener: (error: Error | undefined) => void): Unsubscribe;
  close(code?: number, reason?: string): void;
  availableWindow?(): number | undefined;
}

export const CloseCode = {
  CryptoFailure: 4400,
  UnknownDevice: 4401,
  RelayAuthFailed: 4403,
  HostOffline: 4404,
  IdleTimeout: 4408,
  MeshCodeRefused: 4411,
  ResumeRefused: 4413,
  StaleSuiteRecord: 4414,
  RateLimited: 4429,
} as const;

export type CloseCodeValue = (typeof CloseCode)[keyof typeof CloseCode];

export class SecureLinkError extends Error {
  override readonly name = "SecureLinkError";
  readonly code: number | undefined;

  constructor(code: number | undefined, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

export function closeCodeOf(error: Error | undefined): number | undefined {
  if (error === undefined || !("code" in error)) return undefined;
  return typeof error.code === "number" ? error.code : undefined;
}

export class Listeners<T> {
  readonly #listeners = new Set<(value: T) => void>();

  get size(): number {
    return this.#listeners.size;
  }

  add(listener: (value: T) => void): Unsubscribe {
    const wrapped = (value: T): void => listener(value);
    this.#listeners.add(wrapped);
    return () => {
      this.#listeners.delete(wrapped);
    };
  }

  emit(value: T): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(value);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }
}
