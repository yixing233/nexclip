//! 剪贴板隐私保护:临时暂停监听与敏感文本定时清除。
//! 注册模块 `privacy` 并挂载四个命令: `privacy_status`、`privacy_pause_monitor`、
//! `privacy_resume_monitor`、`privacy_set_sensitive_clear`。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::Serialize;
use tauri::State;
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

use crate::settings::{
    normalize_sensitive_clear_delay_seconds, SENSITIVE_CLEAR_MAX_DELAY_SECONDS,
    SENSITIVE_CLEAR_MIN_DELAY_SECONDS,
};
use crate::AppState;

pub const MIN_TEMPORARY_PAUSE_SECONDS: u64 = 1;
pub const MAX_TEMPORARY_PAUSE_SECONDS: u64 = 24 * 60 * 60;
const SENSITIVE_TEXT_MAX_BYTES: usize = 8192;

#[derive(Default)]
struct PauseDeadline {
    deadline: Option<Instant>,
    deadline_epoch_ms: Option<u64>,
    timer: Option<tauri::async_runtime::JoinHandle<()>>,
}

static PAUSE_DEADLINE: OnceLock<Mutex<PauseDeadline>> = OnceLock::new();
static PAUSE_GENERATION: AtomicU64 = AtomicU64::new(0);
static SENSITIVE_CLEAR_GENERATION: AtomicU64 = AtomicU64::new(0);
static CLEAR_TIMER: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);

fn pause_deadline() -> &'static Mutex<PauseDeadline> {
    PAUSE_DEADLINE.get_or_init(|| Mutex::new(PauseDeadline::default()))
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyStatus {
    pub monitor_enabled: bool,
    pub capture_enabled: bool,
    pub temporarily_paused: bool,
    pub pause_until_epoch_ms: Option<u64>,
    pub remaining_pause_seconds: u64,
    pub sensitive_clear_enabled: bool,
    pub sensitive_clear_delay_seconds: u64,
    pub sensitive_clear_min_delay_seconds: u64,
    pub sensitive_clear_max_delay_seconds: u64,
}

fn monitor_should_capture(permanent_enabled: bool, temporarily_paused: bool) -> bool {
    permanent_enabled && !temporarily_paused
}

fn pause_should_end(
    generation: u64,
    current_generation: u64,
    deadline: Instant,
    now: Instant,
) -> bool {
    generation == current_generation && now >= deadline
}

fn is_temporarily_paused() -> bool {
    pause_deadline()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .deadline
        .is_some()
}

pub(crate) fn effective_monitor_enabled(permanent_enabled: bool) -> bool {
    monitor_should_capture(permanent_enabled, is_temporarily_paused())
}

fn epoch_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn build_status(
    monitor_enabled: bool,
    sensitive_clear_enabled: bool,
    sensitive_clear_delay_seconds: u64,
) -> PrivacyStatus {
    let (temporarily_paused, pause_until_epoch_ms, remaining_pause_seconds) = {
        let pause = pause_deadline()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let remaining = pause
            .deadline
            .map(|deadline| {
                deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .div_ceil(1000) as u64
            })
            .unwrap_or(0);
        (pause.deadline.is_some(), pause.deadline_epoch_ms, remaining)
    };
    PrivacyStatus {
        monitor_enabled,
        capture_enabled: monitor_should_capture(monitor_enabled, temporarily_paused),
        temporarily_paused,
        pause_until_epoch_ms,
        remaining_pause_seconds,
        sensitive_clear_enabled,
        sensitive_clear_delay_seconds: normalize_sensitive_clear_delay_seconds(
            sensitive_clear_delay_seconds,
        ),
        sensitive_clear_min_delay_seconds: SENSITIVE_CLEAR_MIN_DELAY_SECONDS,
        sensitive_clear_max_delay_seconds: SENSITIVE_CLEAR_MAX_DELAY_SECONDS,
    }
}

fn status_from_state(state: &AppState) -> PrivacyStatus {
    build_status(
        state.settings.monitor_enabled,
        state.settings.sensitive_clear_enabled,
        state.settings.sensitive_clear_delay_seconds,
    )
}

fn mark_current_clipboard_captured() {
    let seq = unsafe { GetClipboardSequenceNumber() };
    if seq != 0 {
        crate::platform::monitor::mark_captured(seq);
    }
}

fn finish_temporary_pause(generation: u64, deadline: Instant) -> bool {
    if PAUSE_GENERATION.load(Ordering::SeqCst) != generation {
        return false;
    }
    let mut pause = pause_deadline()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !pause_should_end(
        generation,
        PAUSE_GENERATION.load(Ordering::SeqCst),
        deadline,
        Instant::now(),
    ) {
        return false;
    }
    // Mark the clipboard state while pause is still active, before capture can observe resumed state.
    mark_current_clipboard_captured();
    pause.deadline = None;
    pause.deadline_epoch_ms = None;
    true
}

fn begin_temporary_pause(duration: Duration) -> Result<u64, String> {
    let deadline = Instant::now().checked_add(duration)
        .ok_or_else(|| "临时暂停时长超出支持范围".to_string())?;
    let mut pause = pause_deadline().lock().unwrap_or_else(|p| p.into_inner());
    let generation = PAUSE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(previous) = pause.timer.take() { previous.abort(); }
    pause.deadline = Some(deadline);
    pause.deadline_epoch_ms = Some(epoch_now_ms().saturating_add(duration.as_millis() as u64));
    pause.timer = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(deadline.into()).await;
        finish_temporary_pause(generation, deadline);
    }));
    mark_current_clipboard_captured();
    Ok(generation)
}

fn cancel_temporary_pause() -> bool {
    let mut pause = pause_deadline()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    PAUSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Some(timer) = pause.timer.take() { timer.abort(); }
    let was_paused = pause.deadline.is_some();
    if was_paused {
        mark_current_clipboard_captured();
    }
    pause.deadline = None;
    pause.deadline_epoch_ms = None;
    was_paused
}

static VERIFICATION_CODE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?xi)(?:验证码|校验码|动态码|安全码|确认码|登录码|短信码|(?-u:\b(?:verification\s+code|security\s+code|login\s+code|authentication\s+code|one[\s-]?time\s+(?:code|password)|otp|passcode)\b))\s*(?:[:：=]|是|为|is)?\s*([a-z0-9][a-z0-9-]{3,15})",
    )
    .expect("验证码匹配正则无效")
});

static PASSWORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?xi)(?:密码|口令|登录密码|支付密码|(?-u:\b(?:password|passwd|pin)\b))\s*(?:[:：=]|是|为|is)\s*([!-~]{4,64})",
    )
    .expect("密码匹配正则无效")
});

fn looks_like_verification_code(value: &str) -> bool {
    let characters = value.chars().filter(|character| *character != '-').count();
    (4..=12).contains(&characters) && value.chars().any(|character| character.is_ascii_digit())
}

/// 只识别带明确“验证码/密码”标签和相邻值的文本，避免把普通数字或说明句误判为敏感内容。
pub(crate) fn is_sensitive_clipboard_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > SENSITIVE_TEXT_MAX_BYTES {
        return false;
    }
    VERIFICATION_CODE_RE.captures_iter(trimmed).any(|captures| {
        captures
            .get(1)
            .is_some_and(|value| looks_like_verification_code(value.as_str()))
    }) || PASSWORD_RE.is_match(trimmed)
}

pub(crate) fn schedule_sensitive_clear(seq: u32, text: String, delay: Duration) {
    let mut timer = CLEAR_TIMER.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(previous) = timer.take() { previous.abort(); }
    let generation = SENSITIVE_CLEAR_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    *timer = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        for _ in 0..10 {
            if generation != SENSITIVE_CLEAR_GENERATION.load(Ordering::SeqCst)
                || unsafe { GetClipboardSequenceNumber() } != seq
            {
                return;
            }
            let expected_text = text.clone();
            // 子进程等待最长 2 秒，放到阻塞线程池，避免占住 async runtime。
            let result = tauri::async_runtime::spawn_blocking(move || {
                crate::platform::writer::clear_clipboard_if_unchanged(seq, &expected_text)
            })
            .await;
            if generation != SENSITIVE_CLEAR_GENERATION.load(Ordering::SeqCst) {
                return;
            }
            match result {
                Ok(Ok(true)) => return,
                Ok(Ok(false)) => {
                    if unsafe { GetClipboardSequenceNumber() } != seq {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Ok(Err(error)) => {
                    log::warn!("敏感剪贴板清除失败: {error}");
                    return;
                }
                Err(error) => {
                    log::warn!("敏感剪贴板清除任务失败: {error}");
                    return;
                }
            }
        }
        log::warn!("敏感剪贴板在清除时持续被占用");
    }));
}

fn cancel_sensitive_clear() {
    let mut timer = CLEAR_TIMER.lock().unwrap_or_else(|p| p.into_inner());
    SENSITIVE_CLEAR_GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Some(previous) = timer.take() { previous.abort(); }
}

#[tauri::command]
pub fn privacy_status(
    state: State<'_, Arc<Mutex<AppState>>>,
) -> Result<PrivacyStatus, String> {
    let state = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(status_from_state(&state))
}

#[tauri::command]
pub fn privacy_pause_monitor(
    state: State<'_, Arc<Mutex<AppState>>>,
    duration_seconds: u64,
) -> Result<PrivacyStatus, String> {
    if !(MIN_TEMPORARY_PAUSE_SECONDS..=MAX_TEMPORARY_PAUSE_SECONDS).contains(&duration_seconds) {
        return Err(format!(
            "临时暂停时长需在 {MIN_TEMPORARY_PAUSE_SECONDS}-{MAX_TEMPORARY_PAUSE_SECONDS} 秒之间"
        ));
    }
    begin_temporary_pause(Duration::from_secs(duration_seconds))?;
    let state = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(status_from_state(&state))
}

#[tauri::command]
pub fn privacy_resume_monitor(
    state: State<'_, Arc<Mutex<AppState>>>,
) -> Result<PrivacyStatus, String> {
    cancel_temporary_pause();
    let state = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(status_from_state(&state))
}

#[tauri::command]
pub fn privacy_set_sensitive_clear(
    state: State<'_, Arc<Mutex<AppState>>>,
    enabled: bool,
    delay_seconds: u64,
) -> Result<PrivacyStatus, String> {
    let delay_seconds = normalize_sensitive_clear_delay_seconds(delay_seconds);
    let status = {
        let mut state = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.settings.sensitive_clear_enabled = enabled;
        state.settings.sensitive_clear_delay_seconds = delay_seconds;
        crate::settings::save_settings(&state.settings);
        status_from_state(&state)
    };
    if !enabled {
        cancel_sensitive_clear();
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_pause_never_overrides_permanent_monitor_off() {
        assert!(monitor_should_capture(true, false));
        assert!(!monitor_should_capture(true, true));
        assert!(!monitor_should_capture(false, false));
        assert!(!monitor_should_capture(false, true));
    }

    #[test]
    fn temporary_pause_deadline_is_generation_scoped_and_time_bounded() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(10);
        assert!(!pause_should_end(7, 7, deadline, now));
        assert!(!pause_should_end(6, 7, deadline, deadline));
        assert!(pause_should_end(7, 7, deadline, deadline));
        assert!(pause_should_end(
            7,
            7,
            deadline,
            deadline + Duration::from_secs(1)
        ));
    }

    #[test]
    fn sensitive_matcher_accepts_only_explicit_verification_or_password_context() {
        for text in [
            "您的验证码是 482913，5 分钟内有效。",
            "Verification code: A1B2-C3",
            "OTP 123456",
            "验证码 908172",
            "登录密码：123456",
            "Password is correcthorse",
            "password: hunter2",
            "请输入Password: abc123",
            "您的password是 123456",
        ] {
            assert!(is_sensitive_clipboard_text(text), "应识别: {text}");
        }

        for text in [
            "123456",
            "验证码已发送至您的手机",
            "忘记密码怎么办",
            "Password reset required",
            "please check the verification code sent to you",
            "密码太简单",
            "token: abcdef",
            "password manager",
            "password: abc",
            "spin: abc123",
        ] {
            assert!(!is_sensitive_clipboard_text(text), "不应识别: {text}");
        }
    }
}
