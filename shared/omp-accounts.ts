
export const OMP_ACCOUNTS_IPC = {
  listProviders: "omp-accounts:list-providers",
  listAccounts: "omp-accounts:list-accounts",
  login: "omp-accounts:login",
  respond: "omp-accounts:respond",
  cancelLogin: "omp-accounts:cancel-login",
  logout: "omp-accounts:logout",
  loginEvent: "omp-accounts:login-event",
} as const;

export interface OmpLoginProvider {
  id: string;
  name: string;
  available: boolean;
  authenticated: boolean;
}

export interface OmpLogoutAccount {
  credentialId: number;
  provider: string;
  label: string;
  detail: string;
  type: "api_key" | "oauth";
  active: boolean;
}

export type OmpLoginEvent =
  | { kind: "open_url"; url: string; instructions?: string }
  | { kind: "progress"; message: string; tone: "info" | "warning" | "error" }
  | { kind: "input"; requestId: string; title: string; placeholder?: string }
  | { kind: "confirm"; requestId: string; title: string; message?: string }
  | { kind: "select"; requestId: string; title: string; options: string[] }
  | { kind: "closed"; requestId: string };

export type OmpLoginAnswer = string | boolean | null;

export type OmpLoginOutcome = { status: "done"; providerId: string } | { status: "cancelled" } | { status: "failed"; error: string };

export interface OmpAccountsDesktopBridge {
  listProviders(): Promise<OmpLoginProvider[]>;
  listAccounts(providerId: string): Promise<OmpLogoutAccount[]>;
  login(providerId: string): Promise<OmpLoginOutcome>;
  respond(requestId: string, answer: OmpLoginAnswer): Promise<void>;
  cancelLogin(): Promise<void>;
  logout(providerId: string, credentialId: number): Promise<void>;
  onLoginEvent(listener: (event: OmpLoginEvent) => void): () => void;
}
