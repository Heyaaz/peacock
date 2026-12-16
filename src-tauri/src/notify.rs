use serde::Deserialize;
use std::process::Stdio;
use std::sync::OnceLock;
use tauri::{AppHandle, WebviewWindow};
use tokio::process::Command;

const TITLE_LIMIT: usize = 200;
const BODY_LIMIT: usize = 2_000;
const URL_LIMIT: usize = 2_048;
const SESSION_ID_LIMIT: usize = 256;
const IDENTIFIER_PREFIX: &str = "peacock-notice";
const IDENTIFIER_LIMIT: usize = 4_352;
const WITHDRAW_LIMIT: usize = 256;
const SYSTEM_SOUND_DIRECTORY: &str = "/System/Library/Sounds";
const PERMISSION_DENIED: &str =
    "알림 권한이 꺼져 있습니다. 시스템 설정 > 알림에서 Peacock을 허용해 주세요.";

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NotifyAction {
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Inbox,
    Browser,
    Url {
        url: String,
    },
}

#[derive(Deserialize, Debug, Clone)]
pub struct NotifyRequest {
    pub title: String,
    pub body: String,
    pub subtitle: Option<String>,
    pub silent: Option<bool>,
    pub sound: Option<String>,
    pub action: Option<NotifyAction>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SoundPlan {
    Silent,
    Default,
    Named(String),
}

fn hex_encode(value: &str) -> String {
    value.bytes().map(|byte| format!("{byte:02x}")).collect()
}

fn hex_decode(value: &str) -> Option<String> {
    if value.len() % 2 != 0 || value.is_empty() {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(value.get(index..index + 2)?, 16).ok())
        .collect();
    String::from_utf8(bytes?).ok()
}

pub fn identifier_for(action: Option<&NotifyAction>, nonce: &str) -> String {
    match action {
        None => format!("{IDENTIFIER_PREFIX}:none:{nonce}"),
        Some(NotifyAction::Session { session_id }) => {
            format!("{IDENTIFIER_PREFIX}:session:{}:{nonce}", hex_encode(session_id))
        }
        Some(NotifyAction::Inbox) => format!("{IDENTIFIER_PREFIX}:inbox:{nonce}"),
        Some(NotifyAction::Browser) => format!("{IDENTIFIER_PREFIX}:browser:{nonce}"),
        Some(NotifyAction::Url { url }) => {
            format!("{IDENTIFIER_PREFIX}:url:{}:{nonce}", hex_encode(url))
        }
    }
}

pub fn action_from_identifier(identifier: &str) -> Option<NotifyAction> {
    let mut parts = identifier.split(':');
    if parts.next()? != IDENTIFIER_PREFIX {
        return None;
    }
    match parts.next()? {
        "session" => {
            let session_id = hex_decode(parts.next()?)?;
            valid_session_id(&session_id).then_some(NotifyAction::Session { session_id })
        }
        "inbox" => Some(NotifyAction::Inbox),
        "browser" => Some(NotifyAction::Browser),
        "url" => {
            let url = hex_decode(parts.next()?)?;
            valid_url(&url).then_some(NotifyAction::Url { url })
        }
        _ => None,
    }
}

fn valid_session_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= SESSION_ID_LIMIT && !value.contains('\0')
}

fn valid_url(value: &str) -> bool {
    value.starts_with("https://")
        && value.len() <= URL_LIMIT
        && !value.chars().any(|character| character.is_control() || character == ' ')
}

pub fn validate(request: &NotifyRequest) -> Result<(), String> {
    if request.title.trim().is_empty() || request.title.chars().count() > TITLE_LIMIT {
        return Err("Notification title is invalid".into());
    }
    if request.body.chars().count() > BODY_LIMIT {
        return Err("Notification body is too long".into());
    }
    if request
        .subtitle
        .as_deref()
        .is_some_and(|value| value.chars().count() > TITLE_LIMIT)
    {
        return Err("Notification subtitle is too long".into());
    }
    match &request.action {
        Some(NotifyAction::Session { session_id }) if !valid_session_id(session_id) => {
            Err("Notification session is invalid".into())
        }
        Some(NotifyAction::Url { url }) if !valid_url(url) => {
            Err("Notification link must be an https URL".into())
        }
        _ => Ok(()),
    }
}

fn valid_identifier(value: &str) -> bool {
    value.len() <= IDENTIFIER_LIMIT
        && value
            .strip_prefix(IDENTIFIER_PREFIX)
            .and_then(|rest| rest.strip_prefix(':'))
            .is_some_and(|rest| {
                !rest.is_empty()
                    && rest
                        .chars()
                        .all(|character| character.is_ascii_alphanumeric() || matches!(character, ':' | '-'))
            })
}

pub fn validate_withdrawal(identifiers: &[String]) -> Result<(), String> {
    if identifiers.len() > WITHDRAW_LIMIT {
        return Err("Too many notifications to withdraw at once".into());
    }
    if identifiers.iter().all(|identifier| valid_identifier(identifier)) {
        Ok(())
    } else {
        Err("Notification identifier is invalid".into())
    }
}

fn valid_sound_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 32
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, ' ' | '_' | '-'))
}

pub fn sound_plan(silent: bool, sound: Option<&str>) -> SoundPlan {
    if silent {
        return SoundPlan::Silent;
    }
    match sound.map(str::trim) {
        None | Some("") | Some("default") => SoundPlan::Default,
        Some("none") => SoundPlan::Silent,
        Some(name) if valid_sound_name(name) => SoundPlan::Named(name.to_string()),
        Some(_) => SoundPlan::Default,
    }
}

pub fn osascript_plan(request: &NotifyRequest, plan: &SoundPlan) -> (String, Vec<String>) {
    let mut script = String::from("on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)");
    let mut args = vec![request.body.clone(), request.title.clone()];
    if let Some(subtitle) = request.subtitle.as_deref().filter(|value| !value.is_empty()) {
        args.push(subtitle.to_string());
        script.push_str(&format!(" subtitle (item {} of argv)", args.len()));
    }
    match plan {
        SoundPlan::Silent => {}
        SoundPlan::Default => {
            args.push("default".to_string());
            script.push_str(&format!(" sound name (item {} of argv)", args.len()));
        }
        SoundPlan::Named(name) => {
            args.push(name.clone());
            script.push_str(&format!(" sound name (item {} of argv)", args.len()));
        }
    }
    script.push_str("\nend run");
    (script, args)
}

fn system_sound_path(name: &str) -> Option<std::path::PathBuf> {
    if !valid_sound_name(name) {
        return None;
    }
    let path = std::path::Path::new(SYSTEM_SOUND_DIRECTORY).join(format!("{name}.aiff"));
    path.is_file().then_some(path)
}

fn focus_assertions_active(json: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return false;
    };
    value
        .pointer("/data/0/storeAssertionRecords")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|records| !records.is_empty())
        || value
            .get("storeAssertionRecords")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|records| !records.is_empty())
}

fn focus_enabled() -> bool {
    let Some(home) = std::env::var_os("HOME") else {
        return false;
    };
    let path = std::path::PathBuf::from(home)
        .join("Library")
        .join("DoNotDisturb")
        .join("DB")
        .join("Assertions.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    focus_assertions_active(&text)
}

fn play_system_sound(name: &str) {
    if focus_enabled() {
        return;
    }
    let Some(path) = system_sound_path(name) else {
        eprintln!("notification sound {name} is not installed");
        return;
    };
    match Command::new("/usr/bin/afplay")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false)
        .spawn()
    {
        Ok(mut child) => {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = child.wait().await {
                    eprintln!("notification sound failed: {error}");
                }
            });
        }
        Err(error) => eprintln!("notification sound failed: {error}"),
    }
}

pub fn dispatch_action(app: &AppHandle, action: NotifyAction) {
    match action {
        NotifyAction::Session { session_id } => {
            crate::lifecycle::deliver(app, crate::lifecycle::session_shortcut_event(&session_id));
        }
        NotifyAction::Inbox => crate::lifecycle::deliver(app, crate::lifecycle::inbox_event()),
        NotifyAction::Browser => crate::lifecycle::deliver(app, crate::lifecycle::browser_event()),
        NotifyAction::Url { url } => {
            if !valid_url(&url) {
                eprintln!("notification link ignored: not an https URL");
                return;
            }
            match std::process::Command::new("/usr/bin/open")
                .arg(&url)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(mut child) => {
                    std::thread::spawn(move || {
                        let _ = child.wait();
                    });
                }
                Err(error) => eprintln!("notification link failed: {error}"),
            }
        }
    }
}

async fn send_with_osascript(request: &NotifyRequest, plan: &SoundPlan) -> Result<(), String> {
    let (script, args) = osascript_plan(request, plan);
    let output = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("Could not show the notification: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(if stderr.trim().is_empty() {
        "Could not show the notification".to_string()
    } else {
        format!("Could not show the notification: {}", stderr.trim())
    })
}

#[cfg(target_os = "macos")]
mod user_notifications {
    use super::{action_from_identifier, dispatch_action, NotifyRequest, SoundPlan, APP_HANDLE, PERMISSION_DENIED};
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, ProtocolObject};
    use objc2::{define_class, msg_send, MainThreadMarker, MainThreadOnly};
    use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::sync::oneshot;

    const COMPLETION_TIMEOUT: Duration = Duration::from_secs(10);

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PeacockNotificationDelegate"]
        struct NotificationDelegate;

        unsafe impl NSObjectProtocol for NotificationDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                completion.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &DynBlock<dyn Fn()>,
            ) {
                let identifier = response.notification().request().identifier().to_string();
                if let (Some(app), Some(action)) = (APP_HANDLE.get(), action_from_identifier(&identifier)) {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        dispatch_action(&app, action);
                    });
                }
                completion.call(());
            }
        }
    );

    impl NotificationDelegate {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = mtm.alloc::<Self>().set_ivars(());
            unsafe { msg_send![super(this), init] }
        }
    }

    pub fn install() {
        let Some(mtm) = MainThreadMarker::new() else {
            eprintln!("notification delegate must be installed on the main thread");
            return;
        };
        let delegate = NotificationDelegate::new(mtm);
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        std::mem::forget(delegate);
    }

    fn describe(error: *mut NSError) -> String {
        match unsafe { error.as_ref() } {
            Some(error) => error.localizedDescription().to_string(),
            None => "unknown error".to_string(),
        }
    }

    fn request_authorization() -> oneshot::Receiver<Result<bool, String>> {
        let (sender, receiver) = oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let handler = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            let result = if error.is_null() {
                Ok(granted.as_bool())
            } else {
                Err(describe(error))
            };
            if let Some(sender) = sender.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(result);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(
                UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                &handler,
            );
        receiver
    }

    fn add_request(
        request: &NotifyRequest,
        identifier: &str,
        plan: &SoundPlan,
    ) -> oneshot::Receiver<Result<(), String>> {
        let (sender, receiver) = oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&request.title));
        content.setBody(&NSString::from_str(&request.body));
        if let Some(subtitle) = request.subtitle.as_deref().filter(|value| !value.is_empty()) {
            content.setSubtitle(&NSString::from_str(subtitle));
        }
        if matches!(plan, SoundPlan::Default) {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let notification = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(identifier),
            &content,
            None,
        );
        let handler = RcBlock::new(move |error: *mut NSError| {
            let result = if error.is_null() { Ok(()) } else { Err(describe(error)) };
            if let Some(sender) = sender.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(result);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&notification, Some(&handler));
        receiver
    }

    pub fn withdraw(identifiers: &[String]) {
        let values: Vec<Retained<NSString>> =
            identifiers.iter().map(|identifier| NSString::from_str(identifier)).collect();
        let array = NSArray::from_retained_slice(&values);
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.removeDeliveredNotificationsWithIdentifiers(&array);
        center.removePendingNotificationRequestsWithIdentifiers(&array);
    }

    pub async fn send(request: &NotifyRequest, identifier: &str, plan: &SoundPlan) -> Result<(), String> {
        let authorization = tokio::time::timeout(COMPLETION_TIMEOUT, request_authorization())
            .await
            .map_err(|_| "The notification permission request timed out".to_string())?
            .map_err(|_| "The notification permission request was dropped".to_string())??;
        if !authorization {
            return Err(PERMISSION_DENIED.to_string());
        }
        tokio::time::timeout(COMPLETION_TIMEOUT, add_request(request, identifier, plan))
            .await
            .map_err(|_| "The notification was not accepted in time".to_string())?
            .map_err(|_| "The notification request was dropped".to_string())?
            .map_err(|error| format!("Could not show the notification: {error}"))
    }

}

pub fn install(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
    #[cfg(target_os = "macos")]
    if crate::lifecycle::running_from_app_bundle() {
        user_notifications::install();
    }
}

#[tauri::command]
pub async fn native_notify_send(
    window: WebviewWindow,
    request: NotifyRequest,
) -> Result<String, String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("Notifications are only available from the main window".into());
    }
    validate(&request)?;
    let plan = sound_plan(request.silent.unwrap_or(false), request.sound.as_deref());
    #[cfg(target_os = "macos")]
    if crate::lifecycle::running_from_app_bundle() {
        let nonce = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default()
        );
        let identifier = identifier_for(request.action.as_ref(), &nonce);
        user_notifications::send(&request, &identifier, &plan).await?;
        if let SoundPlan::Named(name) = &plan {
            play_system_sound(name);
        }
        return Ok(identifier);
    }
    #[cfg(target_os = "macos")]
    {
        send_with_osascript(&request, &plan).await.map(|()| String::new())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&request, &plan);
        Err("Notifications are only available on macOS".into())
    }
}

#[tauri::command]
pub async fn native_notify_withdraw(
    window: WebviewWindow,
    identifiers: Vec<String>,
) -> Result<(), String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("Notifications are only available from the main window".into());
    }
    validate_withdrawal(&identifiers)?;
    #[cfg(target_os = "macos")]
    {
        if !crate::lifecycle::running_from_app_bundle() {
            return Err("Notifications can only be withdrawn from the packaged app".into());
        }
        if !identifiers.is_empty() {
            user_notifications::withdraw(&identifiers);
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = &identifiers;
        Err("Notifications are only available on macOS".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> NotifyRequest {
        NotifyRequest {
            title: "Claude".into(),
            body: "작업이 끝났습니다.".into(),
            subtitle: None,
            silent: None,
            sound: None,
            action: None,
        }
    }

    #[test]
    fn action_identifiers_round_trip() {
        let actions = [
            NotifyAction::Session { session_id: "n1/세션:x".into() },
            NotifyAction::Inbox,
            NotifyAction::Browser,
            NotifyAction::Url { url: "https://github.com/a/b/releases/tag/v1".into() },
        ];
        for action in actions {
            let identifier = identifier_for(Some(&action), "7-1");
            assert_eq!(action_from_identifier(&identifier), Some(action));
        }
        assert_eq!(action_from_identifier(&identifier_for(None, "7-1")), None);
        assert_eq!(action_from_identifier("other:session:61:1"), None);
        assert_eq!(action_from_identifier("peacock-notice:session:zz:1"), None);
        assert_eq!(action_from_identifier("peacock-notice:session::1"), None);
    }

    #[test]
    fn only_https_links_survive_the_round_trip() {
        let identifier = identifier_for(
            Some(&NotifyAction::Url { url: "file:///etc/passwd".into() }),
            "1",
        );
        assert_eq!(action_from_identifier(&identifier), None);
        let mut value = request();
        value.action = Some(NotifyAction::Url { url: "http://example.com".into() });
        assert!(validate(&value).is_err());
        value.action = Some(NotifyAction::Url { url: "https://example.com/a b".into() });
        assert!(validate(&value).is_err());
        value.action = Some(NotifyAction::Url { url: "https://example.com/a".into() });
        assert!(validate(&value).is_ok());
    }

    #[test]
    fn validation_rejects_empty_or_oversized_text() {
        let mut value = request();
        assert!(validate(&value).is_ok());
        value.title = "  ".into();
        assert!(validate(&value).is_err());
        value.title = "x".repeat(TITLE_LIMIT + 1);
        assert!(validate(&value).is_err());
        value = request();
        value.body = "x".repeat(BODY_LIMIT + 1);
        assert!(validate(&value).is_err());
        value = request();
        value.action = Some(NotifyAction::Session { session_id: String::new() });
        assert!(validate(&value).is_err());
    }

    #[test]
    fn identifiers_issued_for_every_action_can_be_withdrawn() {
        let nonce = "4294967295-18446744073709551615";
        let actions = [
            None,
            Some(NotifyAction::Session { session_id: "세".repeat(SESSION_ID_LIMIT / 3) }),
            Some(NotifyAction::Inbox),
            Some(NotifyAction::Browser),
            Some(NotifyAction::Url { url: format!("https://example.com/{}", "가".repeat(600)) }),
            Some(NotifyAction::Url { url: format!("https://{}", "x".repeat(URL_LIMIT - 8)) }),
        ];
        let identifiers: Vec<String> = actions
            .iter()
            .map(|action| identifier_for(action.as_ref(), nonce))
            .collect();
        assert!(validate_withdrawal(&identifiers).is_ok());
        assert!(identifiers.iter().all(|identifier| identifier.len() <= IDENTIFIER_LIMIT));
        assert!(validate_withdrawal(&[]).is_ok());
    }

    #[test]
    fn withdrawal_only_accepts_identifiers_this_app_issued() {
        let issued = identifier_for(Some(&NotifyAction::Browser), "7-1");
        assert!(validate_withdrawal(&[issued.clone()]).is_ok());
        for rejected in [
            "",
            "peacock-notice",
            "peacock-notice:",
            "peacock-noticeX:browser:1",
            "other:browser:1",
            " peacock-notice:browser:1",
            "peacock-notice:browser:1\n",
            "peacock-notice:browser:1 2",
            "peacock-notice:브라우저:1",
            "com.apple.notification:1",
        ] {
            assert!(
                validate_withdrawal(&[issued.clone(), rejected.to_string()]).is_err(),
                "{rejected:?} must be rejected"
            );
        }
        let oversized = format!("peacock-notice:{}", "a".repeat(IDENTIFIER_LIMIT));
        assert!(validate_withdrawal(&[oversized]).is_err());
        let many = vec![issued; WITHDRAW_LIMIT];
        assert!(validate_withdrawal(&many).is_ok());
        let too_many = vec![many[0].clone(); WITHDRAW_LIMIT + 1];
        assert!(validate_withdrawal(&too_many).is_err());
    }

    #[test]
    fn sound_settings_choose_a_plan() {
        assert_eq!(sound_plan(true, Some("Glass")), SoundPlan::Silent);
        assert_eq!(sound_plan(false, None), SoundPlan::Default);
        assert_eq!(sound_plan(false, Some("default")), SoundPlan::Default);
        assert_eq!(sound_plan(false, Some("none")), SoundPlan::Silent);
        assert_eq!(sound_plan(false, Some("Glass")), SoundPlan::Named("Glass".into()));
        assert_eq!(sound_plan(false, Some("../../etc")), SoundPlan::Default);
        assert!(system_sound_path("../x").is_none());
    }

    #[test]
    fn osascript_arguments_never_embed_user_text() {
        let mut value = request();
        value.title = "\" & do shell script \"x".into();
        value.subtitle = Some("sub".into());
        let (script, args) = osascript_plan(&value, &SoundPlan::Named("Glass".into()));
        assert!(!script.contains("do shell script"));
        assert_eq!(
            script,
            "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name (item 4 of argv)\nend run"
        );
        assert_eq!(args[0], "작업이 끝났습니다.");
        assert_eq!(args[2], "sub");
        assert_eq!(args[3], "Glass");
        let (silent_script, silent_args) = osascript_plan(&request(), &SoundPlan::Silent);
        assert!(!silent_script.contains("sound name"));
        assert_eq!(silent_args.len(), 2);
    }

    #[test]
    fn detects_active_focus_assertions() {
        assert!(focus_assertions_active(
            r#"{"data":[{"storeAssertionRecords":[{"assertionUUID":"a"}]}]}"#
        ));
        assert!(!focus_assertions_active(
            r#"{"data":[{"storeAssertionRecords":[]}]}"#
        ));
        assert!(!focus_assertions_active(
            r#"{"data":[{"storeInvalidationRecords":[{"x":1}]}]}"#
        ));
        assert!(!focus_assertions_active("not json"));
    }
}
