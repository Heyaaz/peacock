import type { AgentKindId } from "./agent-contract.js";
import type { AgentAvailability } from "./terminal-ipc.js";

export type SignInMethod = "browser" | "api-key";

export interface SignInProvider {
  id: string;
  name: string;
  method: SignInMethod;
  preset: string;
  signUpUrl: string;
}

export const RECOMMENDED_SIGN_IN_PROVIDER_ID = "openai-codex";

export const SIGN_IN_PROVIDERS: readonly SignInProvider[] = [
  {
    id: "openai-codex",
    name: "ChatGPT Plus/Pro",
    method: "browser",
    preset: "codex-medium",
    signUpUrl: "https://chatgpt.com/",
  },
  {
    id: "anthropic",
    name: "Claude Pro/Max",
    method: "browser",
    preset: "claude-opus",
    signUpUrl: "https://claude.ai/",
  },
  {
    id: "cursor",
    name: "Cursor",
    method: "browser",
    preset: "cursor-medium",
    signUpUrl: "https://cursor.com/",
  },
  {
    id: "xai",
    name: "Grok (xAI)",
    method: "browser",
    preset: "grok-46-medium",
    signUpUrl: "https://grok.com/",
  },
  {
    id: "kimi-code",
    name: "Kimi Code",
    method: "browser",
    preset: "kimi-coding-plan-medium",
    signUpUrl: "https://www.kimi.com/code",
  },
  {
    id: "zai",
    name: "Z.AI GLM Coding Plan",
    method: "api-key",
    preset: "glm-medium",
    signUpUrl: "https://z.ai/subscribe",
  },
  {
    id: "minimax-code",
    name: "MiniMax Coding Plan",
    method: "api-key",
    preset: "minimax-medium",
    signUpUrl: "https://platform.minimax.io/",
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    method: "api-key",
    preset: "opencodego",
    signUpUrl: "https://opencode.ai/go",
  },
];

export type OnboardingStep = "agent" | "install" | "sign-in";

export type OnboardingEvent =
  | { type: "install-progress"; receivedBytes: number; totalBytes?: number }
  | { type: "open-url"; url: string; instructions?: string }
  | { type: "prompt"; message: string };

export interface SignInResult {
  switchedModel: boolean;
}

export const ONBOARDING_IPC = {
  pendingStep: "agent-control:onboarding:pending-step",
  listAgents: "agent-control:onboarding:list-agents",
  chooseAgent: "agent-control:onboarding:choose-agent",
  needsSignIn: "agent-control:onboarding:needs-sign-in",
  installGjc: "agent-control:onboarding:install-gjc",
  signIn: "agent-control:onboarding:sign-in",
  answer: "agent-control:onboarding:answer",
  cancelSignIn: "agent-control:onboarding:cancel-sign-in",
  dismiss: "agent-control:onboarding:dismiss",
  event: "agent-control:onboarding:event",
} as const;

export interface OnboardingDesktopBridge {
  pendingStep(): Promise<OnboardingStep | null>;
  listAgents(): Promise<AgentAvailability[]>;
  chooseAgent(agentKind: AgentKindId): Promise<OnboardingStep | null>;
  needsSignIn(): Promise<boolean>;
  installGjc(): Promise<{ version: string }>;
  signIn(providerId: string): Promise<SignInResult>;
  answer(text: string): Promise<void>;
  cancelSignIn(): Promise<void>;
  dismiss(): Promise<void>;
  onEvent(listener: (event: OnboardingEvent) => void): () => void;
}
