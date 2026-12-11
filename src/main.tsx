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
// Settings holds the language the user picked. The renderer's own record is only a
// cache and can disagree (a window that never chose defaults to Korean), so the host
// value wins — except in system mode, where the OS locale decides.
if (!quickInputBridge && settingsBridge && getLanguageMode() !== 'system') {
  const loaded = await settingsBridge.getPreferences().catch(() => undefined)
  if (loaded) setLanguageMode(loaded.language)
}
// The English dictionary is part of the bundle now, so the first paint already
// carries it when the session is set to English.
if (getLanguage() === 'en') await ensureEnglishDictionary()
initializeTheme()

const mount = document.getElementById('root')

if (!mount) {
  throw new Error('Application mount is missing')
}

if (quickInputBridge) {
  // The quick input window may reach only its own channels, so it skips the
  // backend and the settings calls the main window makes at startup.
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

/**
 * Chooses the backend this window will run on.
 *
 * Inside the desktop app the window talks to the host process over IPC. A plain
 * browser is the remote client instead: it reaches the same runtime through the
 * host's remote access server, which is the only way a phone or another personal
 * machine can see real sessions.
 *
 * The mock backend exists for UI work and for the `--smoke` run, so it is
 * reachable only by asking for it explicitly. It must never stand in for a real
 * runtime that failed: it answers `state: "connected"` with invented sessions and
 * transcripts, so substituting it showed a green dot and a working-looking window
 * while nothing was attached. The whole point of this app is that its screen is
 * the source of truth about the agent, which makes a silent swap to fiction the
 * worst thing it can do.
 *
 * The implementation is a separate chunk, loaded only on that explicit path.
 * Desktop builds keep the chunk so `--smoke` can open `dist/index.html?backend=mock`.
 * The web production build omits it.
 *
 * A backend that cannot connect is returned anyway. It reports its own failure
 * through `getConnection`, and the shell renders that state with a retry, which
 * is what lets a user recover once the runtime is back.
 */
async function selectBackend(): Promise<AgentBackend> {
  const params = new URLSearchParams(window.location.search)
  const forceMock = params.get('backend') === 'mock'
  const desktop = window.agentControlDesktop?.gjc
  const browserOrigin =
    window.location.protocol === 'http:' || window.location.protocol === 'https:'
  if (forceMock || (!desktop && !browserOrigin)) {
    if (import.meta.env.DEV || __GAJAE_INCLUDE_MOCK__) {
      const { MockAgentBackend } = await import('./backend/mock-agent-backend')
      // `?sample=readme` is the English sample the README clips record on.
      const mock = new MockAgentBackend(params.get('sample'))
      // The inspector smoke needs a session long enough that mounting every row would be
      // visible, to prove the transcript is windowed.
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

/**
 * Installs the remote client as a PWA.
 *
 * Only the static app shell is cached by the worker; session data and the device
 * token are always fetched live. Registration failures are silent: a browser
 * without service worker support still gets the working app.
 */
function registerRemoteServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return
  if (window.location.protocol !== 'https:' && window.location.hostname !== '127.0.0.1' && window.location.hostname !== 'localhost')
    return
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  })
}
