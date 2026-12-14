import {
  SIGN_IN_PROVIDERS,
  type OnboardingEvent,
  type OnboardingStep,
  type SignInResult,
} from '../shared/onboarding.js'
import { isAgentKindId, type AgentKindId, type NewSessionChoice } from '../shared/agent-contract.js'
import { agentCatalogEntry } from '../shared/agent-catalog.js'
import type { AgentAvailability } from '../shared/terminal-ipc.js'
import type { CommandRunner } from './environment-check.js'
import type { GjcInstallProgress, GjcInstallResult } from './gjc-installer.js'
import { GjcSignIn, type SpawnSignIn } from './gjc-sign-in.js'
import { hasNoAvailableModels } from './provider-login.js'

export interface OnboardingServiceOptions {
  enabled: boolean
  isDone(): boolean
  markDone(): void
  locateGjc(): Promise<string | undefined>
  run: CommandRunner
  environment(): Record<string, string>
  install(
    onProgress: (progress: GjcInstallProgress) => void,
  ): Promise<GjcInstallResult>
  reconnect(): Promise<void>
  applyModelPreset(preset: string): Promise<void>
  openExternal(url: string): Promise<void>
  spawn?: SpawnSignIn
  newSession(): NewSessionChoice | undefined
  chooseNewSession(choice: NewSessionChoice): void
  listAgents(): Promise<AgentAvailability[]>
}

export class OnboardingService {
  private signIn: GjcSignIn | undefined
  private signingIn = false
  private cancelRequested = false

  constructor(private readonly options: OnboardingServiceOptions) {}

  async pendingStep(): Promise<OnboardingStep | null> {
    if (!this.options.enabled || this.options.isDone()) return null
    const choice = this.options.newSession()
    if (!choice) return 'agent'
    return this.gjcStep(choice.agentKind)
  }

  listAgents(): Promise<AgentAvailability[]> {
    return this.options.listAgents()
  }

  async chooseAgent(agentKind: unknown): Promise<OnboardingStep | null> {
    if (!isAgentKindId(agentKind)) throw new Error('Unknown agent')
    if (agentKind !== 'gjc') {
      const agent = (await this.options.listAgents()).find((candidate) => candidate.id === agentKind)
      if (!agent?.installed) throw new Error(`${agent?.name ?? agentKind} is not installed`)
    }
    this.options.chooseNewSession({ agentKind, surface: agentCatalogEntry(agentKind).defaultSurface })
    return this.gjcStep(agentKind)
  }

  private async gjcStep(agentKind: AgentKindId): Promise<OnboardingStep | null> {
    if (agentKind !== 'gjc') {
      this.options.markDone()
      return null
    }
    const gjc = await this.options.locateGjc()
    if (!gjc) return 'install'
    const noModels = await hasNoAvailableModels(this.options.run, gjc)
    if (noModels === true) return 'sign-in'
    if (noModels === false) this.options.markDone()
    return null
  }

  async needsSignIn(): Promise<boolean> {
    if (!this.options.enabled) return false
    const gjc = await this.options.locateGjc()
    return gjc
      ? (await hasNoAvailableModels(this.options.run, gjc)) === true
      : false
  }

  async installGjc(
    emit: (event: OnboardingEvent) => void,
  ): Promise<{ version: string }> {
    if (await this.options.locateGjc())
      throw new Error('GJC is already installed')
    const { version } = await this.options.install((progress) =>
      emit({ type: 'install-progress', ...progress }),
    )
    await this.options.reconnect().catch(() => undefined)
    return { version }
  }

  async startSignIn(
    providerId: string,
    emit: (event: OnboardingEvent) => void,
  ): Promise<SignInResult> {
    const provider = SIGN_IN_PROVIDERS.find(
      (candidate) => candidate.id === providerId,
    )
    if (!provider) throw new Error('Unknown sign-in provider')
    if (this.signingIn) throw new Error('A sign-in is already in progress')
    this.signingIn = true
    let switchModel = false
    try {
      const executable = await this.options.locateGjc()
      if (!executable) throw new Error('GJC is not installed')
      if (this.cancelRequested) throw new Error('Sign-in cancelled')
      switchModel =
        (await hasNoAvailableModels(this.options.run, executable)) === true
      if (this.cancelRequested) throw new Error('Sign-in cancelled')
      this.signIn = new GjcSignIn({
        executable,
        provider: provider.id,
        method: provider.method,
        env: this.options.environment(),
        spawn: this.options.spawn,
        onEvent: (event) => {
          if (event.type === 'open-url')
            void this.options.openExternal(event.url).catch(() => undefined)
          emit(event)
        },
      })
      await this.signIn.finished
    } finally {
      this.signIn = undefined
      this.signingIn = false
      this.cancelRequested = false
    }
    if (switchModel) await this.options.applyModelPreset(provider.preset)
    this.options.markDone()
    return { switchedModel: switchModel }
  }

  answer(text: string): void {
    if (!this.signIn) throw new Error('No sign-in is waiting for an answer')
    this.signIn.answer(text)
  }

  cancelSignIn(): void {
    if (!this.signingIn) return
    this.cancelRequested = true
    this.signIn?.cancel()
  }

  dismiss(): void {
    this.cancelSignIn()
    this.options.markDone()
  }
}
