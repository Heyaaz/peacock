import './renamed-storage'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import type { AgentBackend } from './backend/agent-backend'
import { AppErrorBoundary } from './app/app-error-boundary'
import { BackendProvider } from './backend/backend-provider'
import { GjcAgentBackend } from './backend/gjc-agent-backend'
import { RemoteAgentBackend } from './backend/remote-agent-backend'
import { initializeTheme } from './theme'
import { ensureEnglishDictionary, initializeLanguage, getLanguage, getLanguageMode, setLanguageMode } from './i18n'
import './index.css'

initializeLanguage()
const quickInputBridge =
  new URLSearchParams(window.location.search).get('window') === 'quick-input'
    ? window.agentControlDesktop?.quickInput
    : undefined
const settingsBridge = window.agentControlDesktop?.settings
if (!quickInputBridge && settingsBridge && getLanguageMode() !== 'system') {
  const loaded = await settingsBridge.getPreferences().catch(() => undefined)
  if (loaded) setLanguageMode(loaded.language)
}
if (getLanguage() === 'en') await ensureEnglishDictionary()
initializeTheme()

const mount = document.getElementById('root')

if (!mount) {
  throw new Error('Application mount is missing')
}

if (quickInputBridge) {
  const { QuickInput } = await import('./app/quick-input')
  createRoot(mount).render(
    <StrictMode>
      <QuickInput bridge={quickInputBridge} />
    </StrictMode>,
  )
} else {
  createRoot(mount).render(
    <StrictMode>
      <AppErrorBoundary>
        <BackendProvider backend={await selectBackend()}>
          <App />
        </BackendProvider>
      </AppErrorBoundary>
    </StrictMode>,
  )
}

async function selectBackend(): Promise<AgentBackend> {
  const params = new URLSearchParams(window.location.search)
  const forceMock = params.get('backend') === 'mock'
  const desktop = window.agentControlDesktop?.gjc
  const browserOrigin =
    window.location.protocol === 'http:' || window.location.protocol === 'https:'
  if (forceMock || (!desktop && !browserOrigin)) {
    if (import.meta.env.DEV || __GAJAE_INCLUDE_MOCK__) {
      const { MockAgentBackend } = await import('./backend/mock-agent-backend')
      const mock = new MockAgentBackend(params.get('sample'))
      const seed = Number.parseInt(params.get('seedTranscript') ?? '', 10)
      if (Number.isFinite(seed) && seed > 0) mock.seedLargeTranscript(seed)
      return mock
    }
    throw new Error('Mock backend is not included in this build')
  }
  if (desktop) return new GjcAgentBackend(desktop, window.agentControlDesktop?.terminal)
  const remote = new RemoteAgentBackend()
  registerRemoteServiceWorker()
  return remote
}

function registerRemoteServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return
  if (window.location.protocol !== 'https:' && window.location.hostname !== '127.0.0.1' && window.location.hostname !== 'localhost')
    return
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  })
}
