import { Wifi } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { RemoteAccessBridge } from "../../shared/remote-protocol";
import { RemoteAgentBackend } from "../backend/remote-agent-backend";
import { BackendContext } from "../backend/backend-context";
import { t, useLanguage } from "../i18n";
import { RemoteRequestError } from "../remote/client";
import {
  PushPermissionError,
  browserPush,
  browserPushEnvironment,
  currentPushSubscription,
  disablePush,
  enablePush,
  fetchPushKey,
  isAppleMobile,
  pushAvailability,
  registerWithHost,
  sharePushText,
  type PushBrowser,
  type PushEnvironment,
  type PushHostClient,
} from "../remote/push";
import { ConnectionSwitch } from "./remote-access-panel";
import "./phone-push.css";

/**
 * The phone's notification switch (#305), one row of the phone settings sheet.
 *
 * Besides on and off it has to explain the cases where it cannot work: a phone
 * browser tab on iOS (push only reaches a home-screen app), a browser without
 * push, notices blocked in the OS, and a phone the host admitted by its Tailscale
 * login, which cannot hold a subscription until it is paired with a code.
 */

/** The host refuses push to the owner's tailnet identity with 403; every other device gets further. */
function isIdentityRefusal(failure: unknown): boolean {
  return failure instanceof RemoteRequestError && failure.status === 403;
}

function failureText(failure: unknown, turningOn: boolean): string {
  if (failure instanceof PushPermissionError)
    return failure.permission === "denied"
      ? t("알림이 차단되어 있습니다. 기기 설정에서 Peacock 알림을 허용해 주세요.")
      : t("알림을 허용하지 않아 켜지 않았습니다.");
  const message = failure instanceof Error ? failure.message : String(failure);
  return turningOn ? t`알림을 켜지 못했습니다: ${message}` : t`알림을 끄지 못했습니다: ${message}`;
}

export interface PhonePushToggleProps {
  client: PushHostClient;
  /** Pairs this browser with a code, for a phone the host let in by its Tailscale login. */
  bridge?: Pick<RemoteAccessBridge, "pair">;
  /** Tests pass a fixed browser; the app reads the real one. */
  environment?: PushEnvironment;
  browser?: PushBrowser;
}

export function PhonePushToggle({ client, bridge, environment, browser }: PhonePushToggleProps) {
  const language = useLanguage();
  const env = useMemo(() => environment ?? browserPushEnvironment(), [environment]);
  const push = useMemo(() => browser ?? browserPush(), [browser]);
  const availability = pushAvailability(env);
  const labelId = useId();
  /** null until this browser's subscription has been read. */
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [needsPairing, setNeedsPairing] = useState(false);
  /** Bumped by a pairing, so the key and the subscription are read again under the new token. */
  const [pairings, setPairings] = useState(0);
  // Read ahead of the tap: after the permission prompt, iOS wants the subscription to follow without a network wait.
  const hostKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (availability !== "available") return;
    let active = true;
    void (async () => {
      const key = await fetchPushKey(client).catch((failure: unknown) => {
        if (active && isIdentityRefusal(failure)) setNeedsPairing(true);
        return undefined;
      });
      if (!active) return;
      hostKey.current = key;
      const subscription = await currentPushSubscription(push).catch(() => undefined);
      if (!active) return;
      setSubscribed(subscription !== undefined);
      // Subscribing is idempotent, so the host relearns a phone it lost track of (paired
      // again, or its file restored) every time the sheet opens.
      if (subscription && key) void registerWithHost(client, subscription).catch(() => undefined);
    })();
    return () => {
      active = false;
    };
  }, [availability, client, push, pairings]);

  // The worker shows the sentences it was last given, so a language change hands it new ones.
  useEffect(() => {
    if (!subscribed) return;
    void push
      .existingRegistration()
      .then((registration) => {
        if (registration) sharePushText(registration);
      })
      .catch(() => undefined);
  }, [language, push, subscribed]);

  const blocked = availability === "available" && push.permission() === "denied";

  const toggle = (): void => {
    if (busy || subscribed === null) return;
    const turningOn = !subscribed;
    setBusy(true);
    setNotice("");
    // enablePush asks for permission before its first await, so the prompt stays inside this tap.
    const work = turningOn ? enablePush(client, push, hostKey.current) : disablePush(client, push);
    void work
      .then(
        () => setSubscribed(turningOn),
        (failure: unknown) => {
          if (isIdentityRefusal(failure)) setNeedsPairing(true);
          else setNotice(failureText(failure, turningOn));
        },
      )
      .finally(() => setBusy(false));
  };

  const hint =
    availability === "needs-home-screen"
      ? t("Safari나 Chrome의 공유 메뉴에서 홈 화면에 추가한 뒤 그 아이콘으로 열면 알림을 받을 수 있습니다. 홈 화면 앱에서는 연결 코드로 한 번 더 연결해야 합니다.")
      : availability === "unsupported"
        ? isAppleMobile(env)
          ? t("이 iOS 버전에서는 알림을 받을 수 없습니다. iOS 16.4 이상이 필요합니다.")
          : t("이 브라우저에서는 알림을 받을 수 없습니다.")
        : needsPairing
          ? t("Tailscale 로그인만으로 들어온 기기는 알림을 받을 수 없습니다. Mac의 기기 연결에서 연결 코드를 만들어 이 기기를 한 번 연결해 주세요.")
          : blocked
            ? t("알림이 차단되어 있습니다. 기기 설정에서 Peacock 알림을 허용해 주세요.")
            : t("승인이 필요하거나 응답이 끝나면 알립니다. 알림은 브라우저 회사의 푸시 서버를 거치며, 세션 이름이나 내용은 담기지 않습니다.");

  return (
    <div className="phone-settings-row phone-push">
      <div className="phone-push__head">
        <span className="phone-settings-row__label" id={labelId}>
          {t("알림")}
        </span>
        <ConnectionSwitch
          checked={subscribed === true && !needsPairing}
          disabled={availability !== "available" || blocked || needsPairing || busy}
          loading={availability === "available" && !needsPairing && subscribed === null}
          labelledBy={labelId}
          onToggle={toggle}
          name="phone-push"
        />
      </div>
      <p className="phone-push__hint">{hint}</p>
      {needsPairing && bridge && (
        <PushPairing
          bridge={bridge}
          onPaired={() => {
            setNeedsPairing(false);
            setSubscribed(null);
            setPairings((value) => value + 1);
          }}
        />
      )}
      {notice && (
        <p className="phone-push__error" role="alert">
          {notice}
        </p>
      )}
    </div>
  );
}

/** A pairing code field for a phone that came in by its Tailscale login and has no token yet. */
function PushPairing({ bridge, onPaired }: { bridge: Pick<RemoteAccessBridge, "pair">; onPaired: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="phone-push__pairing"
      onSubmit={(event) => {
        event.preventDefault();
        const candidate = code.trim();
        if (!candidate) {
          setError(t("연결 코드를 입력해 주세요."));
          return;
        }
        setBusy(true);
        setError("");
        void bridge
          .pair(candidate)
          .then(
            () => {
              setCode("");
              onPaired();
            },
            (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)),
          )
          .finally(() => setBusy(false));
      }}
    >
      <input
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder={t("연결 코드")}
        aria-label={t("연결 코드")}
        inputMode="text"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        maxLength={16}
      />
      <button className="button-primary" type="submit" disabled={busy}>
        {busy ? <span className="mini-spinner" /> : <Wifi size={14} aria-hidden="true" />}
        {busy ? t("연결 중") : t("연결")}
      </button>
      {error && (
        <p className="phone-push__error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * The row as the phone settings sheet places it: the switch on the remote
 * client, nothing on the desktop, where macOS notifications have their own settings.
 */
export function PhonePushSetting() {
  // read without the hook's throw: a sheet drawn outside a backend (its own tests) has no phone to notify
  const backend = useContext(BackendContext);
  if (!(backend instanceof RemoteAgentBackend)) return null;
  return <PhonePushToggle client={backend.client} bridge={backend.remoteAccess} />;
}
