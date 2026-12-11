# Remote access

A phone or a second personal machine runs the same app as a *remote client* of
the host, over an HTTPS address the host publishes with Tailscale Serve. It is not
a second runtime: both clients drive the one `GjcSdkController` in the host
process, so a session started here shows up there and the result of an action is
the same on both screens.

Setup, on the desktop, in Settings → 기기 연결 (원격 접속 (Tailscale)):

1. Turn it on. The host binds `127.0.0.1:8791` (configurable) and maps it with
   `tailscale serve --bg --https=443`. Loopback only; Tailscale Funnel / public
   exposure is not supported.
2. Press `보기 전용 코드` or `조작 가능 코드`. A code is valid for five minutes and
   works exactly once.
3. Scan the QR code, or open `https://<machine>.<tailnet>.ts.net/` and type the
   code.

A device signed in to the same tailnet account as this machine skips the code.
`tailscale serve` stamps each request with the login that owns the node it came
from, so a request that arrived through the local tailscaled, from a tailnet
address, not through Funnel, and naming this machine's own login is the owner and
is admitted directly. Everything else — another person's device, a tagged node, a
forged header — still needs a code.

What a paired device may do:

| Permission        | Allowed                                                                                            | Refused (stays desktop-only)                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 보기 전용 (view)   | session list, status, transcripts, diffs, artifacts, queued messages, what is left of each subscription | everything below                                                                  |
| 조작 가능 (control) | those, plus send, steer, queue, cancel, tool approval, mark read, new sessions at a project root, rename, model and effort, reading files in a session's folder | delete/fork/resume/compact sessions, the mode switch, git commit/push, host settings |

Host-destructive work keeps its host confirmation dialog, which a remote
device cannot answer, so it is not exposed at all. The permission is enforced in
the host: a view-only device that calls the control endpoints directly gets
`403`.

The phone does not draw a control it cannot use. Its backend lists what the host
does not expose in `unsupportedActions` (`src/backend/backend-actions.ts`), and the
window leaves out the button, menu entry or slash command behind each name: new
session, rename, delete and hide, fork, resume and past sessions, compact, the
model and effort pickers (the model stays on screen as text), ⇧⇥ effort cycling,
goal controls, git stage/commit/push, and the settings entry. A call that still
arrives (a stale tab) is refused with the "desktop only" reason as before. Offering
one again is a host operation plus deleting its name from
`REMOTE_UNSUPPORTED_ACTIONS`; the window needs no change. A view-only phone draws
none of the session controls at all (new session, rename, the model and effort
pickers and the rest), whatever its backend offers; only its own settings sheet stays.

Another computer's terminals (opt-in, off by default):

- A shell never travels with the session list or the event stream. A phone can
  still open the shells of another computer (a mesh machine such as an Air) once
  the owner turns on two switches in 기기 연결: `터미널 권한` on the phone's
  detail (control devices only; a pairing code never carries it, and turning the
  device view-only drops it), and `휴대폰에서 이 컴퓨터 터미널 허용` on that
  computer's detail. This Mac's own shells never open on a phone: from one, a phone
  could edit the files that grant it access. The owner's Tailscale identity gets no
  terminal access either; pair the phone with a code.
- These terminals have their own routes, `/api/terminals` (the list) and
  `/api/terminals/<id>/screen` (the screen as text, at most 500 lines of
  history, `GET` only), behind one gate checked on every request, and once more
  when a screen comes back from the other computer. A device that may not open a
  terminal, and a terminal that does not exist, get the same `403`.
- A phone only reads what the desktop opened. A session whose terminal the desktop
  has not opened answers `409` (open it on the desktop first), an ended one `410`;
  the host never starts, restarts or ends a terminal for a phone.
- When a computer's terminal is added or deleted, or a device's terminal access
  changes, the host sends a frame named `terminals` on the event stream that says only that the
  list changed; the phone reads the list again.
- The live view is `GET /api/terminals/<id>/stream`, an event stream of one
  passive attach. Its first frame, `hello`, carries the attach ID and the size the
  terminal has on its computer; the phone draws that grid with xterm (the web
  build allows no WebAssembly, which the ghostty renderer needs), shrinking the
  font to its width and then scrolling sideways. The attach never resizes the
  terminal, never asks the phone's display or reports its focus, and drops the
  replies a viewer's terminal makes to queries, so the desktop keeps the terminal
  as it was. It attaches as hc's `resumed` viewer, which takes the size only once
  it types, and that size is the terminal's own.
- Typing is `POST /api/terminals/<id>/input` with `{attachId, seq, data}`: the
  page's `Origin` is required, a body is at most 64 KB, and a device may type at
  most 64K characters and 40 requests a second into one terminal. `seq` one past
  the last typed is typed, an older one is answered as already done, and one that
  skips ahead closes the view (`409`). The phone sends one request at a time and
  never sends an unanswered one again; it says the outcome is unknown instead.
  Before each input the host asks the terminal's size, and when the desktop
  resized it the view closes (`409`) with nothing typed.
- A device may hold two live views and the host eight. The host keeps no replay
  buffer: a phone that stops reading holds the terminal's output back (it is
  never dropped) and is let go after 30 seconds.
- Turning either switch off, making the device view-only, revoking it, or the
  desktop closing the session closes its live views at once. A screen the phone
  already showed stays on the phone.
- The host log records each live view's opening and closing (device, session,
  computer, time, characters in and out), never what was typed or shown.

The host confirmation is drawn in the app's style but owned by the main
process (`electron/confirm-overlay.ts`): a separate window over Peacock with
JavaScript off, whose two buttons submit to a URL that never loads; the main
process reads the answer from the navigation it cancels. The renderer can ask
for it but cannot answer it. Sidebar delete and hide ask first through
`confirmSessionRemoval`, so the row leaves only after the user agrees, and the
delete itself then reuses that answer once (`IpcSecurity.preauthorize`) instead
of asking twice.

Security shape:

- `Host` and `Origin` are checked against this machine's loopback and tailnet
  names, and a cross-origin write is refused before authentication.
- Tailnet identity is only believed when `tailscale serve` produced it: the request
  must arrive from the local tailscaled, carry a single `X-Forwarded-For` address
  on the tailnet, name this machine's own login, and show no `Tailscale-Funnel-Request`.
  If `tailscale status` stops answering, identity access closes with it.
- Static app assets are public; session data never is. The device token travels
  in an `Authorization` header, never in a URL.
- A device token is 32 random bytes. The host stores only `HMAC(secret, token)`
  in `remote-devices.json` (mode `0600`); the phone keeps the token in
  `localStorage`.
- A pairing code is carried in the URL fragment (`#pair=…`), which browsers never
  send to a server, and is removed from the address bar before it is used.
- `접근 해제` deletes the device record immediately: later requests answer `401`
  and the device's open event stream is closed. A device admitted by identity never
  paired and is not in that list: to cut one off, turn remote access off or remove
  the device from the tailnet.

Subscription limits (the rings and the line under the composer) are read by the host from
the providers' local traces and handed to a phone as `GET /api/usage`, which a view-only
device may call. The host reads the files at most once every 30 seconds however many devices
ask. Claude Code's rows are named by the signed-in e-mail address on the desktop; a phone
receives them as `#1`, `#2` (the same order, the in-use mark kept), so no account name leaves
the host. The numbers are the host's, as old as its last session.

Reconnection and duplicate safety:

- The event stream is `text/event-stream` with sequence numbers. A reconnect
  resumes from the last sequence the client actually received; a gap the host can
  no longer replay becomes a snapshot refresh instead of a guess.
- Every control request carries an operation ID. A repeat replays the recorded
  outcome instead of running the instruction twice, and
  `GET /api/operations/<id>` answers what happened to a request whose reply was
  lost.
- A control request that dies without an answer is never resent: the client looks
  the outcome up and reports `전송 결과를 확인할 수 없습니다` when there is none.

The remote client installs as a PWA. Its service worker caches static app assets
only — `/api/` responses and the device token are always fetched live.

Sessions from a phone (design M5). A 조작 가능 device may start, rename and
re-model sessions, in a narrower form than the desktop's dialog; everything else in
the table above stays desktop-only.

- `POST /api/sessions` starts a session. The host rebuilds the request from the
  title, folder, runtime, agent and (GJC only) model profile, and drops the rest:
  no worktree, branch, launch options or work link. The folder must be one of
  `GET /api/session-roots`, the project roots of this Mac's own sessions a phone can
  see, matched exactly after resolving symlinks (not a folder inside one). Home,
  Documents, Desktop, Downloads and `/` are never offered. A shell is never started:
  a herdr session must name a non-shell agent. The operation ID keeps a retried
  request to one session; one device may start five a minute, and none while
  sixteen sessions are already working. Only a start the host would make counts
  toward the five: a refused folder or agent does not. The sixth is answered as a
  failed operation ("Too many new sessions; wait a minute").
- `POST /api/sessions/<id>/rename` takes a title cleaned to one line, without
  control or text-direction characters, cut to 120 characters.
- `POST /api/sessions/<id>/config` changes the model or the effort only, to a value
  from the list the host last published for that session (`session.config`); a mode
  is refused. `GET /api/sessions/<id>/config-options` hands a phone that list, which
  it would otherwise only hear when it next changes. The list is kept by the remote
  access service, not the listener, so access switched on (or moved to another
  port) after a session opened still knows its model and effort.

Files and search from a phone (design M6). These are reads; nothing here changes
a file on the Mac, and nothing of another machine's is read.

- `GET /api/sessions/<id>/files?path=<dir>` lists one folder of a session's folder
  on this Mac, and `GET /api/sessions/<id>/file?path=<file>` reads one file
  (조작 가능 only: a view-only device sees names, never contents). A path is relative
  to the session's folder; an absolute path, `..`, a backslash or a control
  character is refused. The folder and the target are resolved through symlinks and
  must stay inside the folder (with the separator, so `/proj` never admits
  `/proj-secret`); a link is listed only while it points inside. Sockets, FIFOs and
  devices are refused, and `.git`, `.ssh`, `.aws`, `.kube`, `.docker`, every
  name starting with `.env` (`.envrc` included), `.dev.vars`, `.yarnrc.yml`,
  `credentials.json`, keys and certificates (`.p8` and `AuthKey_*.p8` among them)
  and Terraform's `*.tfvars` are neither listed nor read. A folder is checked
  again once read, as a file is once open. A file over 8 MB is refused; an image (SVG included) comes
  back as a data URL shown in an `<img>`, a PDF or binary file as its size only. No
  answer carries an absolute path. A session on another machine, a hidden session and
  a session working in home, Documents, Desktop, Downloads or `/` are refused.
- `GET /api/sessions/<id>/workspace-files` hands `@` the session's file names
  without those secret names; a chosen name goes into the message as text, and a
  native attachment stays refused.
- `GET /api/search?q=<words>&scope=transcripts|sessions&limit=<n>` runs the
  desktop's conversation search. The query is at most 200 characters and the limit
  40 rows (20 sessions); the host asks its index for more, drops rows of hidden
  sessions and of sessions the phone does not list, and cuts to the limit after that.

## How the pieces connect

Three different links carry the traffic, and each has its own security model.

```mermaid
flowchart LR
  subgraph phone["Phone or browser"]
    app["Peacock web app<br/>(home-screen app or tab)"]
  end
  subgraph mac["This Mac (the host)"]
    serve["Tailscale Serve<br/>https://mac.tailnet.ts.net"]
    host["Peacock host<br/>127.0.0.1:8791"]
    store[("remote-devices.json<br/>remote-access.json<br/>remote-push.json")]
  end
  relay["Your relay<br/>(on your tailnet)"]
  subgraph other["Another Mac (e.g. an Air)"]
    peer["Peacock<br/>(accepting connections)"]
    hc["herdr-core (hc)<br/>its shells"]
  end
  pushsvc["Apple / Google<br/>push service"]

  app -- "① HTTPS over Tailscale<br/>device token or owner login" --> serve --> host
  host --- store
  host -- "② end-to-end encrypted<br/>(the relay sees only ciphertext)" --> relay --> peer --> hc
  host -- "③ encrypted Web Push<br/>{kind, sessionId} only" --> pushsvc --> app
```

1. **Phone → this Mac.** Tailscale is the network: the host listens on loopback only
   and Tailscale Serve publishes it inside your tailnet, never on the internet
   (Funnel is refused). Every request then proves who it is with a device token or
   the owner's Tailscale login (below).
2. **This Mac → another Mac.** Macs reach each other through a relay you run. The
   two ends agree keys with each other and encrypt everything between them, so the
   relay forwards bytes it cannot read. A phone never talks to the other Mac: the
   host opens that Mac's terminals on the phone's behalf, after its own checks.
3. **This Mac → phone notifications.** A notice goes through the phone's push
   service (Apple for iOS, Google for Chrome). It is encrypted for the phone and
   carries only what kind of notice it is and which session; the lock screen text
   ("승인이 필요합니다", "응답이 끝났습니다") is fixed and names no session.

## Who gets in

A request is one of two kinds of caller. They differ in what they may reach.

| | Owner login | Paired device |
| --- | --- | --- |
| How it proves itself | Tailscale Serve stamps the request with the login of the device it came from, and that login is this Mac's own | A token the device received when it typed a pairing code |
| Needs a code | No | Once, then the token is kept in that browser |
| Permission | 조작 가능 | 보기 전용 or 조작 가능, as chosen when the code was made |
| Shows in 기기 연결 | No | Yes, and can be changed or revoked there |
| Push notifications | No | Yes |
| Other computers' terminals | No | Only with 터미널 권한 on |

The owner login is a convenience for your own devices, and it cannot be revoked
from the app. That is why the reachable-from-anywhere powers (notifications and
terminals) need a paired device: one you can see in the list and take back.

A token lives in one browser's storage. On iOS a home-screen app and a Safari or
Chrome tab keep separate storage, so pair the one you use (the home-screen app, for
notifications). Pairing again makes a **new** device: the old entry is not reused,
and the new one starts with 터미널 권한 off.

## When a phone may open another computer's terminal

Every terminal request (the list, the screen, the live view, each keystroke) goes
through the same gate, and every check must pass:

```mermaid
flowchart TD
  start(["Phone asks for a terminal"]) --> who{"Paired device?<br/>(not the owner login)"}
  who -- no --> deny["403 — not listed"]
  who -- yes --> perm{"조작 가능?"}
  perm -- no --> deny
  perm -- yes --> flag{"터미널 권한 on<br/>for this device?"}
  flag -- no --> deny
  flag -- yes --> shell{"A shell session,<br/>not an agent?"}
  shell -- no --> deny
  shell -- yes --> where{"On another computer?<br/>(this Mac's shells never open)"}
  where -- no --> deny
  where -- yes --> allowed{"That computer's<br/>휴대폰에서 이 컴퓨터 터미널 허용 on?"}
  allowed -- no --> deny
  allowed -- yes --> open{"Opened on the desktop?"}
  open -- no --> notopen["409 — open it on the desktop first"]
  open -- yes --> ok(["Listed, readable, typeable"])
```

- A denied terminal and a missing one get the same `403`, so a phone cannot probe
  which sessions exist.
- Turning either switch off, making the device 보기 전용, revoking it, or the desktop
  closing the session ends the phone's live views at once.
- The phone attaches as a passive viewer: it never resizes the terminal or takes its
  focus. If the desktop resized it, the next keystroke closes the view instead of
  typing at the old size, and the phone reconnects at the new size.

## Limits

The app caps the following. Anything not listed (how many other computers, how
many sessions) is bounded only by the relay and the machines themselves.

| What | Limit | When it is reached | Why | Where |
| --- | --- | --- | --- | --- |
| Other computers in 기기 연결 | none | — | Each one is a relay connection only while in use | `electron/mesh/mesh-store.ts` |
| Computers a phone may open shells on | 64 | Extra entries are dropped when the setting is read | Keeps a hand-edited settings file bounded | `MAX_TERMINAL_MACHINES`, `electron/remote/settings.ts` |
| Paired phones and browsers | 24 | A new pairing is refused: remove one first | Each is a standing credential; the list should stay reviewable | `MAX_DEVICES`, `electron/remote/devices.ts` |
| Phone pairing code | 5 minutes, one use | The code stops working; make a new one | A code shown on screen should not outlive the moment | `PAIRING_TTL_MS`, `electron/remote/devices.ts` |
| Wrong pairing codes | 8 per address, 40 in all, per 5 minutes | Further tries are refused until the window passes | Makes guessing a code impractical | `electron/remote/devices.ts` |
| Computer-to-computer code | 10 minutes | Make a new one | Same as above | 기기 추가 → 다른 컴퓨터 |
| Push subscriptions | 4 per device | A fifth replaces the oldest | A reinstalled app gets a new endpoint; old ones lapse | `MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE`, `electron/remote/push.ts` |
| Undelivered notification kept | 6 hours | The push service drops it | A turn that ended hours ago is still worth hearing about, a day later is not | `electron/remote/push.ts` |
| Live terminal views | 2 per device, 8 on the host | `429`; close one first | Each is a live attach over the relay | `electron/remote/server.ts` |
| A phone that stops reading a live view | 30 seconds | The view is closed | The terminal's output waits for a stalled phone and is never dropped | `electron/remote/server.ts` |
| Terminal input | 64 KB a request; 64K characters and 40 requests a second, per device and terminal | refused (`413` or `429`), nothing is typed | A paste can not flood the other computer | `electron/remote/server.ts` |
| New sessions from a phone | 5 a minute per device; none while 16 sessions are working | The request fails with a reason | A stuck button or script can not start dozens of agents | `electron/remote/session-control.ts` |
| A file read from a phone | 8 MB | Refused | Matches the desktop file panel | `REMOTE_FILE_MAX_BYTES`, `shared/remote-mobile.ts` |
| A search from a phone | 200 characters; 40 rows (20 sessions) | The query is refused / the list is cut | Keeps one search cheap for the host | `shared/remote-mobile.ts` |

## Adding another Mac

Each Mac runs its own Peacock. Connecting them lets this Mac open the other one's
terminals and files, and (with the switches below) lets a phone reach that Mac's
shells through this one.

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant B as Other Mac (Peacock)
  participant R as Your relay
  participant A as This Mac (Peacock)
  You->>B: 기기 연결 → 이 Mac 설정: relay address, turn on 다른 기기가 이 Mac에 접속하도록 허용
  B->>R: Registers and waits for connections
  You->>B: + 기기 추가 → 다른 컴퓨터 → 다른 컴퓨터가 이 Mac에 접속하게 하기 → QR·코드 만들기
  B-->>You: Code or link (10 minutes) and a 보안 확인 코드
  You->>A: + 기기 추가 → 다른 컴퓨터 → 다른 컴퓨터에 연결, type the code
  A->>R: Connects to the other Mac through the relay
  A-->>You: 보안 확인 코드
  Note over You,A: Both screens must show the same 보안 확인 코드. If they differ, do not connect.
  A->>B: Encrypted session, its terminals and files open from this Mac
```

1. **Install Peacock on the other Mac.**
2. **Point it at your relay.** On the other Mac, in Settings → 기기 연결 → 이 Mac 설정,
   type your relay's address in 중계 서버 주소 and press 적용. Every Mac in the mesh
   uses the same relay, for example `http://100.x.y.z:8787` for one running on your
   tailnet. There is no default relay: until an address is set, connections stay off.
3. **Let it accept connections.** Turn on 다른 기기가 이 Mac에 접속하도록 허용.
4. **Make a code there.** + 기기 추가 → 다른 컴퓨터 → 다른 컴퓨터가 이 Mac에 접속하게
   하기 → QR·코드 만들기. The code (or link) is valid for ten minutes.
5. **Use it here.** On this Mac: + 기기 추가 → 다른 컴퓨터 → 다른 컴퓨터에 연결, and type
   the code or paste the link.
6. **Compare the 보안 확인 코드.** Both Macs show one; they must match. A mismatch
   means something between them is not the Mac you think, so stop.
7. **Optional, for a phone:** in the other Mac's detail on *this* Mac, turn on
   휴대폰에서 이 컴퓨터 터미널 허용; in the phone's detail, turn on 터미널 권한. Open the
   terminal once on the desktop; it then appears in the phone's sidebar.

### When the other Mac's shell does not show on the phone

Work down this list; each item is one of the gate's checks above.

1. Did you change the switches on **this** Mac, the one the phone connects to?
   Switches on the other Mac only govern phones paired to *that* Mac.
2. Is the phone a paired device, not the owner login? In the phone's settings sheet,
   a pairing-code field under the notification switch means it is not paired yet.
3. Is it the device you think? Pairing again creates a new entry in 기기 연결 with
   터미널 권한 off; turn it on for the newest iPhone entry.
4. Is the device 조작 가능? 보기 전용 devices cannot hold 터미널 권한.
5. Is 휴대폰에서 이 컴퓨터 터미널 허용 on for that computer?
6. Is the terminal open on the desktop? Unopened ones answer "데스크톱에서 먼저 이
   터미널을 여세요."
