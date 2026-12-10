// #242 browser handoff, in a real Electron: an agent on the scoped CDP gateway asks for help,
// is cut off at once (its child session detached, attach and page commands refused), a wheel
// alone leaves the request open, a key makes the page the person's, nothing the page does
// while they hold it reaches the agent, and handing it back lets the agent attach again and
// see what the person typed. Unit tests fake the debugger and the input events; this is the
// one place they are Chromium's.
import './smoke-isolation.mjs'
import { app, BrowserWindow } from 'electron'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const { BrowserPaneViews } = await import(path.join(root, 'dist-electron/electron/mesh/browser-pane-views.js'))
const { PaneCdpGateway } = await import(path.join(root, 'dist-electron/electron/mesh/pane-cdp.js'))

const failAfter = setTimeout(() => {
  console.error('Browser handoff smoke timed out')
  app.exit(1)
}, 60_000)

const PAGE = '<!doctype html><title>handoff smoke</title><body style="height:4000px">' +
  '<input id="who" autofocus style="font-size:24px"><script>' +
  'document.getElementById("who").focus();' +
  'window.__keys = "";' +
  'addEventListener("keydown", (e) => { window.__keys += e.key }, true);' +
  'setInterval(() => console.log("tick"), 100);</script></body>'

let failures = 0
const check = (ok, label, detail = '') => {
  if (!ok) failures += 1
  say((ok ? 'PASS ' : 'FAIL ') + label + (detail ? ' -- ' + detail : ''))
}
// stderr: stdout to a pipe is asynchronous on macOS and app.exit drops what it still holds.
const say = (line) => console.error(line)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function client(port, secret) {
  const sock = net.connect(port, '127.0.0.1')
  let buf = Buffer.alloc(0)
  let nextId = 1
  const waiting = new Map()
  const events = []
  const state = { closed: false, held: false, heldPageEvents: [] }
  const send = (msg) => sock.write(Buffer.concat([Buffer.from(JSON.stringify(msg)), Buffer.of(0)]))
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (let end = buf.indexOf(0); end !== -1; end = buf.indexOf(0)) {
      const msg = JSON.parse(buf.subarray(0, end).toString())
      buf = buf.subarray(end + 1)
      if (typeof msg.id === 'number' && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg)
        waiting.delete(msg.id)
      } else if (msg.method) {
        events.push(msg)
        if (state.held && !msg.method.startsWith('Peacock.') && !msg.method.startsWith('Target.')) state.heldPageEvents.push(msg.method)
      }
    }
  })
  sock.on('close', () => { state.closed = true })
  const ready = new Promise((resolve) => sock.on('connect', () => { send({ secret }); resolve() }))
  const call = (method, params = {}, sessionId) => new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    send({ id, method, params, ...(sessionId ? { sessionId } : {}) })
  })
  return { ready, call, events, state, end: () => sock.end() }
}

async function attach(c) {
  const targets = await c.call('Target.getTargets')
  const target = targets.result?.targetInfos?.find((t) => t.type === 'page') ?? targets.result?.targetInfos?.[0]
  const attached = await c.call('Target.attachToTarget', { targetId: target?.targetId, flatten: true })
  return { target, attached, sessionId: attached.result?.sessionId }
}

// An ESM entry's top-level await holds back 'ready' until the module finishes, so the run starts from whenReady.
async function main() {
const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE) })
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = 'http://127.0.0.1:' + server.address().port + '/'

// Chromium drops synthetic keys sent to a page in a hidden window, so it is shown, without taking focus.
const window = new BrowserWindow({ width: 900, height: 700, show: false })
window.showInactive()
await window.loadURL('data:text/html,<body style="background:#111">')
const ID = 'smoke-pane'
let gateway
const views = new BrowserPaneViews(() => window, () => undefined, {
  onClosed: (id) => gateway?.revoke(id),
  getAgentControl: (id) => gateway?.grantInfo(id),
  onPersonInput: (id) => gateway?.personInput(id),
})
gateway = new PaneCdpGateway((id) => views.contents(id), () => views.notifyState(ID), { log: (m) => console.error(m) })
views.show(ID, url, { x: 0, y: 0, width: 900, height: 700 })
const page = views.contents(ID)
for (let i = 0; i < 100 && (page.isLoading() || page.getURL() !== url); i += 1) await wait(50)
check(page.getURL() === url, 'pane loaded the test page', page.getURL())

// Before any grant: synthetic keys reach this page, so a miss later is the gateway's doing.
page.focus()
page.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
page.sendInputEvent({ type: 'char', keyCode: 'a' })
page.sendInputEvent({ type: 'keyUp', keyCode: 'a' })
await wait(300)
check(await page.executeJavaScript('window.__keys') === 'a', 'synthetic keys reach the page before any grant')
await page.executeJavaScript('window.__keys = ""; document.getElementById("who").value = ""')
const control = () => gateway.grantInfo(ID)?.control
const grant = await gateway.issueGrant(ID, 'smoke')
const c = client(grant.port, grant.secret)
await c.ready

// 1. Attached, the agent reads the page.
const first = await attach(c)
check(Boolean(first.sessionId), 'agent attaches to the pane', JSON.stringify(first.attached.error ?? first.target?.url))
await c.call('Runtime.enable', {}, first.sessionId)
const before = await c.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, first.sessionId)
check(before.result?.result?.value === 'handoff smoke', 'agent reads the page before asking', JSON.stringify(before.result ?? before.error))

// 2. Asking cuts the agent off.
const req = await c.call('Peacock.requestHelp', { reason: 'smoke: sign in please', kind: 'sign-in' })
c.state.held = true
const requestId = req.result?.requestId
check(Boolean(requestId) && req.result?.state === 'pending', 'requestHelp answers pending with a requestId', JSON.stringify(req.result ?? req.error))
await wait(400)
check(c.events.some((e) => e.method === 'Target.detachedFromTarget'), 'its session is detached the moment it asks')
check(control() === 'help_requested', 'pane is help_requested', String(control()))
const blocked = await c.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, first.sessionId)
check(blocked.error?.code === -32010 || blocked.error?.code === -32001, 'page command on the old session is refused', JSON.stringify(blocked.error ?? blocked.result))
const reattach = await c.call('Target.attachToTarget', { targetId: first.target?.targetId, flatten: true })
check(reattach.error?.code === -32010, 'attach while asking is refused with -32010', JSON.stringify(reattach.error ?? reattach.result))
say('info debugger attached while asking: ' + page.debugger.isAttached())

// 3. A wheel alone does not take the page.
page.sendInputEvent({ type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: -120 })
await wait(400)
check(control() === 'help_requested', 'a wheel alone leaves the request open', String(control()))

// 4. A key does: the page is the person's, and what they type stays on it.
const inputSeen = []
const spy = (_e, ev) => inputSeen.push(ev.type)
page.on('input-event', spy)
page.focus()
for (const ch of ['h', 'i']) {
  page.sendInputEvent({ type: 'keyDown', keyCode: ch })
  page.sendInputEvent({ type: 'char', keyCode: ch })
  page.sendInputEvent({ type: 'keyUp', keyCode: ch })
}
await wait(500)
page.off('input-event', spy)
check(control() === 'human_control', 'typing on the page makes it the person\'s', String(control()) + ' input-events=' + JSON.stringify([...new Set(inputSeen)]))
const status1 = await c.call('Peacock.helpStatus', { requestId, waitMs: 0 })
check(status1.result?.state === 'human_control', 'helpStatus says human_control', JSON.stringify(status1.result ?? status1.error))
const ctrlEvents = c.events.filter((e) => e.method === 'Peacock.controlChanged').map((e) => e.params?.control)
check(ctrlEvents.includes('help_requested') && ctrlEvents.includes('human_control'), 'controlChanged told the agent each step', JSON.stringify(ctrlEvents))

// 5. A held helpStatus is let go when the person hands it back.
const held = c.call('Peacock.helpStatus', { requestId, waitMs: 30_000 })
await wait(300)
const t0 = Date.now()
gateway.handBack(ID)
const status2 = await held
c.state.held = false
check(status2.result?.state === 'ended' && Date.now() - t0 < 2000, 'a waiting helpStatus returns at hand-back', JSON.stringify(status2.result ?? status2.error))
check(status2.result?.reattach === true && status2.result?.url === url, 'ended reply carries reattach and the url', JSON.stringify(status2.result))
check(c.state.heldPageEvents.length === 0, 'no page event reached the agent while it was cut off', c.state.heldPageEvents.length + ' events')
check(control() === 'agent', 'pane is the agent\'s again', String(control()))

// 6. The agent attaches again and sees what the person typed.
const again = await attach(c)
check(Boolean(again.sessionId), 'agent attaches again after hand-back', JSON.stringify(again.attached.error ?? again.target?.url))
const typed = await c.call('Runtime.evaluate', { expression: 'JSON.stringify({ keys: window.__keys, value: document.getElementById("who").value, focus: document.hasFocus() })', returnByValue: true }, again.sessionId)
const seen = JSON.parse(typed.result?.result?.value ?? '{}')
check(seen.keys === 'hi' && seen.value === 'hi', 'the person\'s keys reached the page, and the agent sees them after hand-back', JSON.stringify(seen))

// 7. Declining: ended, declined, with a cooldown.
const req2 = await c.call('Peacock.requestHelp', { reason: 'smoke: again', kind: 'other' })
await wait(200)
gateway.declineHelp(ID)
const status3 = await c.call('Peacock.helpStatus', { requestId: req2.result?.requestId, waitMs: 0 })
check(status3.result?.outcome === 'declined' && status3.result?.retryAfterMs > 0, 'decline ends the request with a cooldown', JSON.stringify(status3.result ?? status3.error))
const req3 = await c.call('Peacock.requestHelp', { reason: 'smoke: once more', kind: 'other' })
check(req3.result?.outcome === 'declined', 'asking during the cooldown gets the same decline', JSON.stringify(req3.result ?? req3.error))

// 8. Revoking closes the connection.
gateway.revoke(ID)
await wait(300)
check(c.state.closed, 'revoking the grant closes the agent connection')
check(!page.debugger.isAttached(), 'revoking detaches the debugger')

clearTimeout(failAfter)
say(failures === 0 ? 'Browser handoff smoke passed' : 'Browser handoff smoke: ' + failures + ' failed')
views.dispose()
await gateway.stop()
server.close()
app.exit(failures === 0 ? 0 : 1)
}

app.whenReady().then(main).catch((error) => {
  console.error(error)
  app.exit(1)
})
