/*
 * The remote client's service worker.
 *
 * Its first job is to make the app installable and to open instantly on a phone.
 * It therefore caches *static app assets* and nothing else: every `/api/` request
 * carries session data and a device token, and a cached copy of either would be
 * served to the next person who unlocks the phone. API traffic is passed straight
 * through, and navigation falls back to the cached shell only when the host is
 * unreachable.
 *
 * Its second job is Web Push (#305), at the end of this file.
 */

const CACHE = 'gajae-remote-v1'
const SHELL = '/'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll([SHELL, '/manifest.webmanifest']))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            // The push sentences the app handed over outlive a worker update (end of this file).
            .filter((name) => name !== CACHE && name !== PUSH_TEXT_CACHE)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

function isStaticAsset(url) {
  return /\.(?:js|css|png|jpg|jpeg|svg|webp|gif|ico|woff2?|webmanifest)$/u.test(url.pathname)
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  // Live session and auth data are never cached, not even for a moment.
  if (url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone()
            void caches.open(CACHE).then((cache) => cache.put(SHELL, copy))
          }
          return response
        })
        .catch(() =>
          caches
            .match(SHELL)
            .then((cached) => cached ?? Response.error()),
        ),
    )
    return
  }

  if (!isStaticAsset(url)) return
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached
      return fetch(request).then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone()
          void caches.open(CACHE).then((cache) => cache.put(request, copy))
        }
        return response
      })
    }),
  )
})

/*
 * Web Push (#305).
 *
 * The host sends `{kind, sessionId}` and nothing else, so the words come from
 * here: the app hands this worker its translated sentences (it cannot read the
 * app's language setting), and the Korean ones below stand in until it has. The
 * worker never calls the host: it holds no device token, and a notice must not
 * be a way to read session data while the phone is locked.
 *
 * Every push shows a notice, even one it cannot read. iOS cancels the
 * subscription of a web app whose pushes show nothing.
 *
 * The kinds mirror shared/remote-push.ts.
 */

const PUSH_TEXT_CACHE = 'gajae-remote-push-text'
const PUSH_TEXT_KEY = '/__peacock/push-text'
const PUSH_TEXT_MESSAGE = 'peacock:push-text'
const OPEN_SESSION_MESSAGE = 'peacock:open-session'
const PUSH_KINDS = ['permission', 'completed', 'failed', 'activity']
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u

const DEFAULT_PUSH_TEXT = {
  permission: { title: '승인이 필요합니다', body: '눌러서 세션을 엽니다.' },
  completed: { title: '응답이 끝났습니다', body: '눌러서 세션을 엽니다.' },
  failed: { title: '오류로 멈췄습니다', body: '눌러서 세션을 엽니다.' },
  activity: { title: '새 활동이 있습니다', body: '눌러서 Peacock을 엽니다.' },
}

function validPushText(value) {
  if (!value || typeof value !== 'object') return false
  return PUSH_KINDS.every((kind) => {
    const entry = value[kind]
    return (
      entry &&
      typeof entry.title === 'string' &&
      typeof entry.body === 'string' &&
      entry.title.length > 0 &&
      entry.title.length <= 120 &&
      entry.body.length <= 240
    )
  })
}

function readPushText() {
  return caches
    .open(PUSH_TEXT_CACHE)
    .then((cache) => cache.match(PUSH_TEXT_KEY))
    .then((response) => (response ? response.json() : undefined))
    .then((text) => (validPushText(text) ? text : DEFAULT_PUSH_TEXT))
    .catch(() => DEFAULT_PUSH_TEXT)
}

self.addEventListener('message', (event) => {
  const data = event.data
  if (!data || data.type !== PUSH_TEXT_MESSAGE || !validPushText(data.text)) return
  const body = JSON.stringify(data.text)
  event.waitUntil(
    caches
      .open(PUSH_TEXT_CACHE)
      .then((cache) =>
        cache.put(PUSH_TEXT_KEY, new Response(body, { headers: { 'Content-Type': 'application/json' } })),
      )
      .catch(() => undefined),
  )
})

function readPush(data) {
  try {
    const payload = data ? data.json() : undefined
    const kind = payload && PUSH_KINDS.includes(payload.kind) ? payload.kind : 'activity'
    const sessionId =
      payload && typeof payload.sessionId === 'string' && SESSION_ID.test(payload.sessionId)
        ? payload.sessionId
        : undefined
    return { kind: sessionId ? kind : 'activity', sessionId }
  } catch {
    return { kind: 'activity', sessionId: undefined }
  }
}

self.addEventListener('push', (event) => {
  const { kind, sessionId } = readPush(event.data)
  event.waitUntil(
    readPushText().then((text) => {
      const copy = text[kind] || DEFAULT_PUSH_TEXT.activity
      return self.registration.showNotification(copy.title, {
        body: copy.body,
        icon: '/icons/icon-192.png',
        // A newer notice about the same session replaces the older one and still alerts.
        tag: sessionId ? `peacock:${sessionId}` : 'peacock',
        renotify: true,
        data: sessionId ? { sessionId } : {},
      })
    }),
  )
})

/*
 * A tap opens the app on the session. A window that is already open is focused
 * and told which session to show; otherwise the app starts with the session in
 * the fragment, which never reaches the host. Either way the app reads the
 * session through its own authenticated API.
 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data || {}
  const sessionId = typeof data.sessionId === 'string' && SESSION_ID.test(data.sessionId) ? data.sessionId : undefined
  event.waitUntil(openApp(sessionId))
})

function openApp(sessionId) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    const open = windows.find((client) => new URL(client.url).origin === self.location.origin)
    if (open) {
      return Promise.resolve(open.focus ? open.focus() : open)
        .catch(() => open)
        .then(() => {
          if (sessionId) open.postMessage({ type: OPEN_SESSION_MESSAGE, sessionId })
        })
    }
    const target = new URL('/', self.location.origin)
    if (sessionId) target.hash = `session=${encodeURIComponent(sessionId)}`
    return self.clients.openWindow(target.href)
  })
}
