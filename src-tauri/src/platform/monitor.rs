//! 剪贴板监听:AddClipboardFormatListener 消息窗口 + 去抖 + 轮询兜底。
//!
//! 移植自 C# ClipboardMonitor 的防御工程(裁剪至无 UI 依赖):
//! - WM_CLIPBOARDUPDATE 触发 → 记录序列号 → 短暂等待后序列号未变才捕获;
//! - 2s 轮询兜底(GetClipboardSequenceNumber 短路,零开销检查);
//! - 防回环:跳过历史条目回写的序列号;
//! - 遇到独占时由看门狗探测，释放后重新检查最新序列号;
//! - 过滤:UU 远程 + 用户自定义进程名。

use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicIsize, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::ClipboardGuard;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HANDLE, HMODULE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::{
    AddClipboardFormatListener, GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber,
    GetOpenClipboardWindow, IsClipboardFormatAvailable, RegisterClipboardFormatW,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Ole::{CF_DIB, CF_HDROP, CF_UNICODETEXT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VIRTUAL_KEY, VK_C, VK_CONTROL, VK_INSERT, VK_LBUTTON, VK_RETURN, VK_X,
};
use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, GetMessageW, GetWindowThreadProcessId, RegisterClassW, MSG,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLIPBOARDUPDATE, WNDCLASSW,
};

/// Keep a short settling interval for clipboard owners publishing multiple formats.
const DEBOUNCE_MS: u64 = 50;
/// 轮询兜底间隔(序列号短路,零开销检查)。
const POLL_MS: u64 = 2000;
/// 持续占用时退回低频健康检查。
const RECOVERY_POLL_MS: u64 = 2_000;

/// 在途捕获数上限:GetClipboardData 是跨进程调用,剪贴板 owner(如远控软件)
/// 延迟渲染挂起时会永久阻塞执行线程。卡死的线程无法安全强杀(会带着已打开的
/// 剪贴板句柄泄漏),只能限制在途数量防堆积。
const MAX_CONCURRENT_CAPTURES: usize = 3;
/// 剪贴板被持续持锁多久后判定为"被独占"并提示用户(毫秒)。
const HELD_BLOCK_THRESHOLD_MS: u128 = 10_000;
/// 看门狗检查间隔。
const WATCHDOG_INTERVAL_MS: u64 = 5_000;
/// 单次捕获超过该时长视为卡死(秒)。
const CAPTURE_STUCK_SECS: u64 = 15;
/// 首次快速补读，后续仍覆盖数秒的延迟渲染。
const CLIPBOARD_RETRY_DELAYS_MS: [u64; 5] = [60, 600, 1200, 2400, 4800];
const MAX_CLIPBOARD_RETRIES: u8 = CLIPBOARD_RETRY_DELAYS_MS.len() as u8;
const CLIPBOARD_RETRY_COOLDOWN: Duration = Duration::from_secs(30);
const CLIPBOARD_HELPER_ARG: &str = "--nexclip-clipboard-read";
const CLIPBOARD_HELPER_MAGIC: &[u8; 4] = b"NXC1";
const MAX_CLIPBOARD_HELPER_RESPONSE_BYTES: u64 = 256 * 1024 * 1024;

static MONITOR_TX: OnceLock<SyncSender<()>> = OnceLock::new();
static LISTENER_WINDOW: AtomicIsize = AtomicIsize::new(0);
static LAST_CAPTURED_SEQ: AtomicU32 = AtomicU32::new(0);
// 捕获有去抖和解码延迟。用户刚复制、历史还没入库时也要拦住迟到的推送。
static LAST_EXTERNAL_CHANGE: AtomicI64 = AtomicI64::new(0);

pub(crate) fn last_external_change() -> i64 {
    LAST_EXTERNAL_CHANGE.load(Ordering::SeqCst)
}
static UNOWNED_UPDATE_SEQ: AtomicU32 = AtomicU32::new(0);
// Keep metadata only. A history row may be reused after another copy or a storage switch.
static RECENT_COPY: Mutex<Option<CapturedCopy>> = Mutex::new(None);
const REPLAY_WINDOW: Duration = Duration::from_secs(2);
const SCREENSHOT_REPLAY_WINDOW: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(crate) struct CapturedCopy {
    pub id: i64,
    pub ticks: i64,
    pub hash: String,
    pub kind: CopyKind,
    pub captured_at: Instant,
    pub restores: u8,
}

#[derive(Clone)]
pub(crate) enum CopyKind {
    Text { rich: bool, line_ending: String },
    Image { screenshot: bool },
}

/// Only timed-out work may overlap with a newer clipboard sequence.
static CAPTURES: Mutex<Vec<CaptureTask>> = Mutex::new(Vec::new());
static CAPTURE_RETRIES: LazyLock<Mutex<std::collections::HashMap<u32, RetryState>>> =
    LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

#[derive(Default)]
struct RetryState {
    attempts: u8,
    exhausted_until: Option<Instant>,
}

fn record_retry_attempt(
    retries: &mut std::collections::HashMap<u32, RetryState>,
    seq: u32,
) -> Option<u8> {
    let retry = retries.entry(seq).or_default();
    if retry.exhausted_until.is_some() {
        return None;
    }
    retry.attempts = retry.attempts.saturating_add(1);
    if retry.attempts > MAX_CLIPBOARD_RETRIES {
        retry.exhausted_until = Some(Instant::now() + CLIPBOARD_RETRY_COOLDOWN);
        None
    } else {
        Some(retry.attempts)
    }
}

struct CaptureTask {
    seq: u32,
    started: Instant,
    stage: &'static str,
    warned: bool,
}

fn reserve_capture(tasks: &mut Vec<CaptureTask>, seq: u32, now: Instant) -> bool {
    if tasks.len() >= MAX_CONCURRENT_CAPTURES
        || tasks
            .iter()
            .any(|t| t.seq == seq || now.duration_since(t.started).as_secs() < CAPTURE_STUCK_SECS)
    {
        return false;
    }
    tasks.push(CaptureTask {
        seq,
        started: now,
        stage: "starting",
        warned: false,
    });
    true
}

pub fn capture_stage(seq: u32, stage: &'static str) {
    if let Some(task) = CAPTURES
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter_mut()
        .find(|t| t.seq == seq)
    {
        task.stage = stage;
    }
}

static WATCHDOG: OnceLock<std::thread::Thread> = OnceLock::new();
static BUSY: AtomicBool = AtomicBool::new(false);

pub(super) fn note_busy() {
    let was_busy = BUSY.swap(true, Ordering::SeqCst);
    if !was_busy {
        recheck_occupancy();
    }
}

pub(super) fn recheck_occupancy() {
    if let Some(watchdog) = WATCHDOG.get() {
        watchdog.unpark();
    }
}

pub(super) fn is_busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}

pub(super) fn listener_window() -> HWND {
    HWND(LISTENER_WINDOW.load(Ordering::SeqCst) as *mut _)
}

// Only the latest local screenshot can be used. External clipboard owners always
// go through the isolated reader, even if they advertise the screenshot format.
static PENDING_SCREENSHOT: Mutex<Option<(u32, Vec<u8>)>> = Mutex::new(None);

pub(super) fn queue_screenshot(seq: u32, png: Vec<u8>) {
    if seq == 0 || MONITOR_TX.get().is_none() || png.len() as u64 > MAX_CLIPBOARD_HELPER_RESPONSE_BYTES {
        return;
    }
    *PENDING_SCREENSHOT.lock().unwrap_or_else(|p| p.into_inner()) = Some((seq, png));
    request_capture();
}

fn take_screenshot(seq: u32) -> Option<Vec<u8>> {
    PENDING_SCREENSHOT.lock().unwrap_or_else(|p| p.into_inner())
        .take_if(|(written, _)| *written == seq).map(|(_, png)| png)
}

fn request_capture() {
    // 远控端可能连续发送大量通知。只保留一次唤醒，消费时再取最新序列号。
    if let Some(tx) = MONITOR_TX.get() {
        let _ = tx.try_send(());
    }
}

/// 剪贴板健康告警(由平台层推给 UI/托盘)。
pub enum ClipboardAlert {
    /// 被某个进程持续独占。
    Blocked { holder: Option<String> },
    /// 从独占状态恢复。
    Recovered,
    /// 单次捕获卡死超过阈值(无法强杀线程,只能告警)。
    CaptureStuck { secs: u64 },
}

type AlertHook = Arc<dyn Fn(ClipboardAlert) + Send + Sync + 'static>;
static ALERT_HOOK: OnceLock<AlertHook> = OnceLock::new();

const CLASS_NAME: &[u16] = &[
    b'N' as u16,
    b'e' as u16,
    b'x' as u16,
    b'C' as u16,
    b'l' as u16,
    b'i' as u16,
    b'p' as u16,
    b'M' as u16,
    b'o' as u16,
    b'n' as u16,
    0,
];

/// 启动监听线程 + 捕获工作线程。`capture(seq)` 在序列号稳定后被调用
/// (工作线程内;打开剪贴板、读取内容都在该线程,绝不占用 GUI 线程)。
pub fn start<F, A>(capture: F, alert: A) -> Result<(), String>
where
    F: Fn(u32) + Send + Sync + 'static,
    A: Fn(ClipboardAlert) + Send + Sync + 'static,
{
    let _ = ALERT_HOOK.set(Arc::new(alert));
    LAST_CAPTURED_SEQ.store(unsafe { GetClipboardSequenceNumber() }, Ordering::SeqCst);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let _ = MONITOR_TX.set(tx);
    let capture = std::sync::Arc::new(capture);

    std::thread::Builder::new()
        .name("clipboard-monitor".into())
        .spawn(move || unsafe { run_listener_thread() })
        .map_err(|e| e.to_string())?;

    std::thread::Builder::new()
        .name("clipboard-capture".into())
        .spawn(move || run_capture_worker(rx, capture))
        .map_err(|e| e.to_string())?;

    // 轮询兜底:ContentChanged 在某些宿主上会丢消息
    std::thread::Builder::new()
        .name("clipboard-poll".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(POLL_MS));
            let seq = unsafe { GetClipboardSequenceNumber() };
            if !BUSY.load(Ordering::SeqCst) && seq != LAST_CAPTURED_SEQ.load(Ordering::SeqCst) {
                request_capture();
            }
        })
        .map_err(|e| e.to_string())?;

    // 看门狗:独立后台线程。即使捕获线程/UI 线程被剪贴板调用挂住,
    // 这里仍能检测到并提示"谁在占用剪贴板"。
    std::thread::Builder::new()
        .name("clipboard-watchdog".into())
        .spawn(run_watchdog)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn notify_alert(alert: ClipboardAlert) {
    if let Some(hook) = ALERT_HOOK.get() {
        let hook = hook.clone();
        // Notification delivery may wait on application state; keep the watchdog independent.
        let _ = std::thread::Builder::new()
            .name("clipboard-alert".into())
            .spawn(move || hook(alert));
    }
}

fn watchdog_delay_ms(held_for: Option<Duration>) -> u64 {
    match held_for.map(|duration| duration.as_millis()) {
        None => WATCHDOG_INTERVAL_MS,
        Some(0..=99) => 50,
        Some(100..=499) => 150,
        Some(500..=1999) => 500,
        Some(_) => RECOVERY_POLL_MS,
    }
}

fn run_watchdog() {
    let _ = WATCHDOG.set(std::thread::current());
    let mut held_since: Option<Instant> = None;
    let mut announced = false;
    loop {
        let interval = watchdog_delay_ms(held_since.as_ref().map(Instant::elapsed));
        std::thread::park_timeout(Duration::from_millis(interval));

        // 有窗口持锁时只查询句柄。无窗口进程也可以占用，须试开并立即关闭。
        let opened_by = unsafe { GetOpenClipboardWindow() };
        let held = match opened_by {
            Ok(window) if window != listener_window() => true,
            Ok(_) => false,
            Err(_) => ClipboardGuard::is_held_externally(),
        };
        let was_busy = BUSY.swap(held, Ordering::SeqCst);
        if held {
            let held_ms = held_since
                .get_or_insert_with(Instant::now)
                .elapsed()
                .as_millis();
            if held_ms >= HELD_BLOCK_THRESHOLD_MS && !announced {
                announced = true;
                let holder = unsafe { clipboard_owner_name() };
                log::warn!(
                    "剪贴板被持续独占 {held_ms}ms,暂停捕获;持锁者={}",
                    holder.as_deref().unwrap_or("未知进程")
                );
                notify_alert(ClipboardAlert::Blocked { holder });
            }
        } else if was_busy {
            // 仅关闭剪贴板不会触发 WM_CLIPBOARDUPDATE。主动补读，沿用原来的去重和过滤。
            held_since = None;
            request_capture();
            if announced {
                announced = false;
                log::info!("剪贴板已恢复可用,重新开始监听");
                notify_alert(ClipboardAlert::Recovered);
            }
        }
        check_stuck_captures();
    }
}

fn check_stuck_captures() {
    // ---- 捕获卡死检测 ----
    let alerts: Vec<_> = {
        let mut tasks = CAPTURES.lock().unwrap_or_else(|p| p.into_inner());
        tasks
            .iter_mut()
            .filter_map(|task| {
                let secs = task.started.elapsed().as_secs();
                if secs < CAPTURE_STUCK_SECS || task.warned {
                    return None;
                }
                task.warned = true;
                Some((secs, task.stage))
            })
            .collect()
    };
    for (secs, stage) in alerts {
        let holder = unsafe { clipboard_owner_name() };
        log::warn!(
            "剪贴板看门狗触发: 阶段={stage}, 持续={secs}s, 持锁者={}",
            holder.as_deref().unwrap_or("无")
        );
        notify_alert(ClipboardAlert::CaptureStuck { secs });
    }
}

unsafe fn run_listener_thread() {
    let hinstance: HMODULE = GetModuleHandleW(None).unwrap_or_default().into();
    let class_name = PCWSTR(CLASS_NAME.as_ptr());
    let wc = WNDCLASSW {
        lpfnWndProc: Some(wnd_proc),
        hInstance: hinstance.into(),
        lpszClassName: class_name,
        ..Default::default()
    };
    RegisterClassW(&wc);
    let hwnd = CreateWindowExW(
        WINDOW_EX_STYLE::default(),
        class_name,
        PCWSTR::null(),
        WINDOW_STYLE::default(),
        0,
        0,
        0,
        0,
        None,
        None,
        hinstance,
        None,
    )
    .unwrap_or_default();
    if hwnd.is_invalid() {
        log::error!("剪贴板监听消息窗口创建失败");
        return;
    }
    if let Err(e) = AddClipboardFormatListener(hwnd) {
        log::error!("AddClipboardFormatListener 失败: {e}");
        return;
    }
    LISTENER_WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
    let mut msg = MSG::default();
    while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
        let _ = windows::Win32::UI::WindowsAndMessaging::TranslateMessage(&msg);
        windows::Win32::UI::WindowsAndMessaging::DispatchMessageW(&msg);
    }
    LISTENER_WINDOW.store(0, Ordering::SeqCst);
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_CLIPBOARDUPDATE {
        // Sample here, before the debounce and helper process outlive the keystroke.
        let down = |key: VIRTUAL_KEY| GetAsyncKeyState(key.0.into()) < 0;
        let seq = GetClipboardSequenceNumber();
        let owner = GetClipboardOwner();
        if !owner.as_ref().is_ok_and(|window| *window == hwnd) {
            LAST_EXTERNAL_CHANGE.store(crate::history::now_ticks(), Ordering::SeqCst);
        }
        if owner.is_err() {
            let copying = down(VK_LBUTTON) || down(VK_RETURN)
                || (down(VK_CONTROL) && (down(VK_C) || down(VK_X) || down(VK_INSERT)));
            UNOWNED_UPDATE_SEQ.store(if copying { 0 } else { seq }, Ordering::SeqCst);
        }
        request_capture();
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn needs_follow_up(finished: u32, current: u32, last_captured: u32) -> bool {
    current != 0 && current != finished && current != last_captured
}

fn run_capture_worker(
    rx: std::sync::mpsc::Receiver<()>,
    capture: std::sync::Arc<impl Fn(u32) + Send + Sync + 'static>,
) {
    while rx.recv().is_ok() {
        let seq = unsafe { GetClipboardSequenceNumber() };
        let local_screenshot = {
            let mut pending = PENDING_SCREENSHOT.lock().unwrap_or_else(|p| p.into_inner());
            if pending.as_ref().is_some_and(|(written, _)| *written != seq)
                && unsafe { GetClipboardSequenceNumber() } == seq {
                *pending = None;
            }
            pending.as_ref().is_some_and(|(written, _)| *written == seq)
        };
        {
            let mut retries = CAPTURE_RETRIES.lock().unwrap_or_else(|p| p.into_inner());
            retries.retain(|retry_seq, _| *retry_seq == seq);
            if let Some(retry) = retries.get_mut(&seq) {
                if retry.exhausted_until.is_some_and(|until| Instant::now() < until) {
                    continue;
                }
                if retry.exhausted_until.take().is_some() {
                    retry.attempts = 0;
                }
            }
        }
        if seq == LAST_CAPTURED_SEQ.load(Ordering::SeqCst) {
            take_screenshot(seq);
            continue;
        }
        // 序列号稳定后才捕获，连续复制时只取最后一次。
        if !local_screenshot {
            std::thread::sleep(Duration::from_millis(DEBOUNCE_MS));
        }
        if unsafe { GetClipboardSequenceNumber() } != seq
            || seq == LAST_CAPTURED_SEQ.load(Ordering::SeqCst)
        {
            continue;
        }
        if super::writer::is_history_write(seq) {
            mark_captured(seq);
            continue;
        }
        if !local_screenshot && is_busy() {
            // A fresh update may be the first sign that a long-held lock was released.
            // Let the watchdog confirm and requeue immediately, even during backoff.
            recheck_occupancy();
            continue;
        }
        // 捕获放短命线程执行:GetClipboardData 可能被挂起的延迟渲染 owner
        // (远控软件)永久卡死,主循环绝不能被拖死。卡死线程留在内核等 owner
        // 唤醒(强杀会泄漏已打开的剪贴板句柄),并发超限时跳过本次序列号。
        if !reserve_capture(
            &mut CAPTURES.lock().unwrap_or_else(|p| p.into_inner()),
            seq,
            Instant::now(),
        ) {
            continue;
        }
        let shot = capture.clone();
        let spawn_result = std::thread::Builder::new()
            .name("clipboard-capture-shot".into())
            .spawn(move || {
                // RAII:即便 capture() panic 也保证计数归还。否则计数只增不减,
                // 累积到上限后所有捕获都被跳过 —— 表现为「复制再也不进剪贴板」。
                struct ActiveGuard(u32);
                impl Drop for ActiveGuard {
                    fn drop(&mut self) {
                        CAPTURES
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .retain(|t| t.seq != self.0);
                        // The worker may have consumed a newer notification while this
                        // slot was occupied. Recheck after releasing it, without spinning
                        // on a failed read of the same sequence.
                        if needs_follow_up(
                            self.0,
                            unsafe { GetClipboardSequenceNumber() },
                            LAST_CAPTURED_SEQ.load(Ordering::SeqCst),
                        ) {
                            request_capture();
                        }
                    }
                }
                let _guard = ActiveGuard(seq);
                // 捕获线程内单独 catch:panic 不得让监听静默停摆
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| shot(seq))).is_err() {
                    log::error!("剪贴板捕获线程 panic(序列号 {seq}),已忽略本次内容");
                }
            });
        if spawn_result.is_err() {
            CAPTURES
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retain(|t| t.seq != seq);
            log::error!("剪贴板捕获线程创建失败,跳过序列号 {seq}");
        }
    }
}

/// 标记序列号已成功处理(含按规则主动忽略的内容)。
pub fn mark_captured(seq: u32) {
    mark_captured_with_copy(seq, None);
}

pub(crate) fn mark_captured_with_copy(seq: u32, copy: Option<CapturedCopy>) {
    take_screenshot(seq);
    let mut recent = RECENT_COPY.lock().unwrap_or_else(|p| p.into_inner());
    if seq != 0 && unsafe { GetClipboardSequenceNumber() } == seq {
        *recent = copy;
        LAST_CAPTURED_SEQ.store(seq, Ordering::SeqCst);
        CAPTURE_RETRIES.lock().unwrap_or_else(|p| p.into_inner()).remove(&seq);
    }
}

pub(crate) fn is_our_screenshot() -> bool {
    unsafe {
        GetClipboardOwner().is_ok_and(|owner| owner == listener_window())
            && IsClipboardFormatAvailable(super::writer::screenshot_format()).is_ok()
    }
}

fn is_replay_candidate(seq: u32, unowned_seq: u32, age: Duration, screenshot: bool) -> bool {
    let window = if screenshot { SCREENSHOT_REPLAY_WINDOW } else { REPLAY_WINDOW };
    seq != 0 && seq == unowned_seq && age <= window
}

pub(crate) fn copy_before_unowned_update(seq: u32) -> Option<CapturedCopy> {
    let recent = RECENT_COPY.lock().unwrap_or_else(|p| p.into_inner());
    let copy = recent.as_ref()?;
    let unowned_seq = UNOWNED_UPDATE_SEQ.load(Ordering::SeqCst);
    let screenshot = matches!(copy.kind, CopyKind::Image { screenshot: true });
    // A window whose process path cannot be queried is still a legitimate owner.
    (is_replay_candidate(seq, unowned_seq, copy.captured_at.elapsed(), screenshot)
        && unsafe { GetClipboardOwner().is_err() && GetClipboardSequenceNumber() == seq })
        .then(|| copy.clone())
}

/// Retry a transient read failure while the clipboard sequence stays unchanged.
/// The worker mailbox coalesces these nudges while a previous helper is still running.
pub fn retry_capture(seq: u32) {
    if seq == 0 || unsafe { GetClipboardSequenceNumber() } != seq {
        return;
    }
    let attempt = {
        let mut retries = CAPTURE_RETRIES.lock().unwrap_or_else(|p| p.into_inner());
        record_retry_attempt(&mut retries, seq)
    };
    let Some(attempt) = attempt else {
        log::warn!("剪贴板读取连续失败 {MAX_CLIPBOARD_RETRIES} 次，30 秒后低频重试(seq={seq})");
        return;
    };
    let delay_ms = CLIPBOARD_RETRY_DELAYS_MS[usize::from(attempt - 1)];
    let _ = std::thread::Builder::new()
        .name("clipboard-retry".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(delay_ms));
            if unsafe { GetClipboardSequenceNumber() } != seq
                || LAST_CAPTURED_SEQ.load(Ordering::SeqCst) == seq
            {
                return;
            }
            request_capture();
        });
}

// ---- 捕获实现(工作线程内调用) ----

/// 文本、HTML 片段、文件路径列表、PNG 字节。
type ClipboardContent = (Option<String>, Option<String>, Vec<String>, Option<Vec<u8>>);

enum HelperRead {
    Content(ClipboardContent),
    Ignored,
    Retry,
}

/// 由 main.rs 在独立子进程中调用。若某个剪贴板 owner 卡在延迟渲染，父进程
/// 会终止这个子进程，系统随之释放它持有的剪贴板句柄。
pub fn run_clipboard_helper(rich_text: bool) -> i32 {
    let result = match ClipboardGuard::try_open() {
        Some(guard) => {
            let snapshot = unsafe { read_locked(rich_text) };
            drop(guard);
            match snapshot.for_capture(None) {
                CaptureRead::Content { data, .. } => HelperRead::Content(data),
                CaptureRead::Ignored => HelperRead::Ignored,
                CaptureRead::Retry => HelperRead::Retry,
            }
        }
        None => HelperRead::Retry,
    };
    match write_helper_result(&result) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("clipboard helper output failed: {error}");
            1
        }
    }
}

/// 读取剪贴板的所有跨进程调用都在 helper 中完成。主进程不会因为延迟渲染
/// owner 卡住而长期持有 OpenClipboard。
fn read_clipboard_via_helper(rich_text: bool) -> Result<HelperRead, ()> {
    let bytes = super::run_clipboard_child(
        &[CLIPBOARD_HELPER_ARG, if rich_text { "1" } else { "0" }],
        None,
        MAX_CLIPBOARD_HELPER_RESPONSE_BYTES,
    )
    .map_err(|_| ())?;
    decode_helper_result(&bytes)
}

fn write_helper_result(result: &HelperRead) -> std::io::Result<()> {
    let bytes = encode_helper_result(result)?;
    let stdout = std::io::stdout();
    stdout.lock().write_all(&bytes)
}

fn encode_helper_result(result: &HelperRead) -> std::io::Result<Vec<u8>> {
    let mut output = Vec::new();
    output.write_all(CLIPBOARD_HELPER_MAGIC)?;
    match result {
        HelperRead::Ignored => output.write_all(&[0])?,
        HelperRead::Retry => output.write_all(&[2])?,
        HelperRead::Content((text, html, files, png)) => {
            output.write_all(&[1])?;
            write_optional_string(&mut output, text.as_deref())?;
            write_optional_string(&mut output, html.as_deref())?;
            let count = u32::try_from(files.len()).unwrap_or(u32::MAX);
            output.write_all(&count.to_le_bytes())?;
            for path in files.iter().take(count as usize) {
                write_blob(&mut output, path.as_bytes())?;
            }
            write_optional_blob(&mut output, png.as_deref())?;
        }
    }
    Ok(output)
}

fn write_optional_string(output: &mut impl Write, value: Option<&str>) -> std::io::Result<()> {
    match value {
        Some(value) => {
            output.write_all(&[1])?;
            write_blob(output, value.as_bytes())
        }
        None => output.write_all(&[0]),
    }
}

fn write_optional_blob(output: &mut impl Write, value: Option<&[u8]>) -> std::io::Result<()> {
    match value {
        Some(value) => {
            output.write_all(&[1])?;
            write_blob(output, value)
        }
        None => output.write_all(&[0]),
    }
}

fn write_blob(output: &mut impl Write, bytes: &[u8]) -> std::io::Result<()> {
    let length = u64::try_from(bytes.len()).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "clipboard data too large")
    })?;
    output.write_all(&length.to_le_bytes())?;
    output.write_all(bytes)
}

fn decode_helper_result(mut bytes: &[u8]) -> Result<HelperRead, ()> {
    if take_helper_bytes(&mut bytes, CLIPBOARD_HELPER_MAGIC.len())? != CLIPBOARD_HELPER_MAGIC {
        return Err(());
    }
    let status = take_helper_bytes(&mut bytes, 1)?[0];
    match status {
        0 => Ok(HelperRead::Ignored),
        2 => Ok(HelperRead::Retry),
        1 => {
            let text = read_optional_string(&mut bytes)?;
            let html = read_optional_string(&mut bytes)?;
            let count = read_helper_u32(&mut bytes)? as usize;
            if count > crate::clipboard::files_meta::MAX_FILES {
                return Err(());
            }
            let mut files = Vec::with_capacity(count);
            for _ in 0..count {
                let value = take_helper_blob(&mut bytes)?;
                files.push(String::from_utf8(value).map_err(|_| ())?);
            }
            let png = read_optional_blob(&mut bytes)?;
            if !bytes.is_empty() {
                return Err(());
            }
            Ok(HelperRead::Content((text, html, files, png)))
        }
        _ => Err(()),
    }
}

fn read_optional_string(bytes: &mut &[u8]) -> Result<Option<String>, ()> {
    Ok(read_optional_blob(bytes)?
        .map(|value| String::from_utf8(value).map_err(|_| ()))
        .transpose()?)
}

fn read_optional_blob(bytes: &mut &[u8]) -> Result<Option<Vec<u8>>, ()> {
    let present = take_helper_bytes(bytes, 1)?[0];
    match present {
        0 => Ok(None),
        1 => Ok(Some(take_helper_blob(bytes)?)),
        _ => Err(()),
    }
}

fn read_helper_u32(bytes: &mut &[u8]) -> Result<u32, ()> {
    let raw = take_helper_bytes(bytes, 4)?;
    Ok(u32::from_le_bytes(raw.try_into().map_err(|_| ())?))
}

fn take_helper_blob(bytes: &mut &[u8]) -> Result<Vec<u8>, ()> {
    let raw = take_helper_bytes(bytes, 8)?;
    let length = u64::from_le_bytes(raw.try_into().map_err(|_| ())?);
    let length = usize::try_from(length).map_err(|_| ())?;
    Ok(take_helper_bytes(bytes, length)?.to_vec())
}

fn take_helper_bytes<'a>(bytes: &mut &'a [u8], length: usize) -> Result<&'a [u8], ()> {
    if bytes.len() < length {
        return Err(());
    }
    let (head, tail) = bytes.split_at(length);
    *bytes = tail;
    Ok(head)
}

/// 用户主动读取（例如 F3 贴图）。解码期间释放系统剪贴板。
pub unsafe fn read_clipboard() -> Result<ClipboardContent, ()> {
    match read_clipboard_via_helper(true)? {
        HelperRead::Content(data) => Ok(data),
        HelperRead::Ignored | HelperRead::Retry => Err(()),
    }
}

pub(crate) enum CaptureRead {
    Content {
        owner_path: Option<String>,
        data: ClipboardContent,
    },
    Ignored,
    Retry,
}

/// 过滤发生在读取之前，避免请求远程应用通过网络延迟渲染剪贴板内容。
pub(crate) fn read_for_capture(
    seq: u32,
    filter: Option<&[String]>,
    rich_text: bool,
) -> CaptureRead {
    let owner = unsafe { GetClipboardOwner() }.unwrap_or_default();
    let owned_by_writer = !owner.is_invalid() && owner == listener_window();
    let owner_path = super::writer::screenshot_source(seq, owned_by_writer)
        .or_else(|| window_process_path(owner));
    if filter.is_some_and(|custom| should_filter_process(owner_path.as_deref(), custom)) {
        let source = owner_path.as_deref().and_then(|p| p.rsplit(['/', '\\']).next());
        log::info!("已按来源过滤剪贴板更新(seq={seq}, source={})", source.unwrap_or("unknown"));
        return CaptureRead::Ignored;
    }
    if super::writer::marked_history_playback(owner) {
        return CaptureRead::Ignored;
    }
    if owned_by_writer {
        if let Some(png) = take_screenshot(seq) {
            if unsafe { GetClipboardSequenceNumber() } != seq {
                return CaptureRead::Retry;
            }
            return CaptureRead::Content { owner_path, data: (None, None, Vec::new(), Some(png)) };
        }
    }
    let data = match read_clipboard_via_helper(rich_text) {
        Ok(HelperRead::Content(data)) => data,
        Ok(HelperRead::Ignored) => return CaptureRead::Ignored,
        Ok(HelperRead::Retry) | Err(()) => return CaptureRead::Retry,
    };
    // helper 读取期间可能已换成另一份剪贴板内容，必须丢弃旧快照并等待最新序列号。
    if unsafe { GetClipboardSequenceNumber() } != seq
        || unsafe { GetClipboardOwner() }.unwrap_or_default() != owner
    {
        return CaptureRead::Retry;
    }
    CaptureRead::Content {
        owner_path,
        data,
    }
}

#[derive(Default)]
struct ClipboardSnapshot {
    files: Vec<String>,
    png: Option<Vec<u8>>,
    dib: Option<Vec<u8>>,
    text: Option<Vec<u8>>,
    html: Option<Vec<u8>>,
    read_failed: bool,
}

impl ClipboardSnapshot {
    fn for_capture(self, owner_path: Option<String>) -> CaptureRead {
        let read_failed = self.read_failed;
        match self.decode() {
            Ok(data) => CaptureRead::Content { owner_path, data },
            Err(()) if read_failed => CaptureRead::Retry,
            Err(()) => CaptureRead::Ignored,
        }
    }

    fn decode(self) -> Result<ClipboardContent, ()> {
        if !self.files.is_empty() {
            return Ok((None, None, self.files, None));
        }
        if let Some(png) = self.png {
            if image::load_from_memory(&png).is_ok() {
                return Ok((None, None, Vec::new(), Some(png)));
            }
            log::warn!("剪贴板 PNG 数据损坏,尝试 DIB 格式");
        }
        if let Some(dib) = self.dib {
            if let Ok(png) = super::writer::dib_to_png(&dib) {
                return Ok((None, None, Vec::new(), Some(png)));
            }
        }
        if let Some(bytes) = self.text {
            let utf16: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let text = String::from_utf16_lossy(&utf16)
                .trim_end_matches('\0')
                .to_string();
            if !text.is_empty() {
                let html = self
                    .html
                    .and_then(|bytes| String::from_utf8(bytes).ok())
                    .and_then(|raw| {
                        crate::clipboard::html_format::get_static_fragment(
                            raw.trim_end_matches('\0'),
                        )
                    });
                return Ok((Some(text), html, Vec::new(), None));
            }
        }
        Err(())
    }
}

unsafe fn read_locked(rich_text: bool) -> ClipboardSnapshot {
    let mut snapshot = ClipboardSnapshot::default();
    // 自己的截图同时提供文件和位图。历史和同步需要实际图片，不能使用临时文件路径。
    let screenshot = IsClipboardFormatAvailable(super::writer::screenshot_format()).is_ok()
        && (IsClipboardFormatAvailable(register_png_format()).is_ok()
            || IsClipboardFormatAvailable(CF_DIB.0 as u32).is_ok());
    if !screenshot && IsClipboardFormatAvailable(CF_HDROP.0 as u32).is_ok() {
        match GetClipboardData(CF_HDROP.0 as u32) {
            Ok(handle) => {
                let files = read_hdrop(HANDLE(handle.0));
                if !files.is_empty() {
                    snapshot.files = files;
                    return snapshot;
                }
            }
            Err(_) => snapshot.read_failed = true,
        }
    }
    // 2. 图片:PNG 注册格式优先,回落 CF_DIB
    snapshot.png = read_format_bytes(register_png_format(), &mut snapshot.read_failed);
    snapshot.dib = read_format_bytes(CF_DIB.0 as u32, &mut snapshot.read_failed);
    // 3. 文本 + HTML
    snapshot.text = read_format_bytes(CF_UNICODETEXT.0 as u32, &mut snapshot.read_failed);
    if rich_text && snapshot.text.is_some() {
        snapshot.html = read_format_bytes(html_format_id(), &mut snapshot.read_failed);
    }
    snapshot
}

unsafe fn read_format_bytes(format: u32, read_failed: &mut bool) -> Option<Vec<u8>> {
    if IsClipboardFormatAvailable(format).is_err() {
        return None;
    }
    let bytes = GetClipboardData(format)
        .ok()
        .and_then(|handle| handle_bytes(handle));
    *read_failed |= bytes.is_none();
    bytes
}

unsafe fn handle_bytes(handle: HANDLE) -> Option<Vec<u8>> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    if handle.0.is_null() {
        return None;
    }
    let hglobal = HGLOBAL(handle.0);
    let size = GlobalSize(hglobal);
    if size == 0 {
        return None;
    }
    let ptr = GlobalLock(hglobal);
    if ptr.is_null() {
        return None;
    }
    let bytes = std::slice::from_raw_parts(ptr as *const u8, size);
    let out = bytes.to_vec();
    let _ = GlobalUnlock(hglobal);
    Some(out)
}

fn read_hdrop(handle: HANDLE) -> Vec<String> {
    let mut out = Vec::new();
    unsafe {
        let hdrop = HDROP(handle.0);
        let count = DragQueryFileW(hdrop, u32::MAX, None);
        for i in 0..count {
            if out.len() >= crate::clipboard::files_meta::MAX_FILES {
                log::info!(
                    "剪贴板文件数超过上限,仅记录前 {} 项",
                    crate::clipboard::files_meta::MAX_FILES
                );
                break;
            }
            // len 是不含结尾 '\0' 的字符数。
            // 注意:windows crate 把 slice.len() 直接当作 Win32 的 cch 参数传入,
            // 而 cch 指的是「缓冲区能容纳的字符数(含结尾 '\0')」。若按 len 分配,
            // 缓冲区比需要少一个 u16,Win32 只能写入 len-1 个字符 ——
            // 表现为路径最后一个字符被吃掉(tsconfig.json → tsconfig.jso)。
            let len = DragQueryFileW(hdrop, i, None) as usize;
            if len == 0 {
                continue;
            }
            let mut buf = vec![0u16; len + 1];
            let n = DragQueryFileW(hdrop, i, Some(&mut buf)) as usize;
            if n > 0 {
                out.push(String::from_utf16_lossy(&buf[..n]));
            }
        }
    }
    out
}

unsafe fn register_png_format() -> u32 {
    let wide: Vec<u16> = "PNG\0".encode_utf16().collect();
    RegisterClipboardFormatW(PCWSTR(wide.as_ptr()))
}

unsafe fn html_format_id() -> u32 {
    let wide: Vec<u16> = "HTML Format\0".encode_utf16().collect();
    RegisterClipboardFormatW(PCWSTR(wide.as_ptr()))
}

// ---- 来源应用(简化版 SourceAppDetector;图标缓存待后续) ----

pub(crate) fn window_process_path(hwnd: HWND) -> Option<String> {
    if hwnd.is_invalid() {
        return None;
    }
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    super::processes::pid_exe_path(pid)
}

/// UU 远程的主控、被控和辅助进程。内置规则只匹配完整进程名。
pub const BUILTIN_FILTERED_PROCESSES: &[&str] = &[
    "gameviewer",
    "gameviewerserver",
    "gameviewerservice",
    "gameviewerlauncher",
    "gameviewerhealthd",
    "uuyc-cli",
    "uuyc-mux",
];

/// 来源应用是否应被过滤(忽略其写入的剪贴板内容)。
pub fn should_filter_process(process_path: Option<&str>, custom: &[String]) -> bool {
    let Some(path) = process_path else {
        return false;
    };
    let file_name = path
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(path)
        .to_lowercase();
    let file_name = file_name.strip_suffix(".exe").unwrap_or(&file_name);
    if BUILTIN_FILTERED_PROCESSES.contains(&file_name) {
        return true;
    }
    custom.iter().any(|c| {
        let c = c.trim().trim_end_matches(".exe").to_lowercase();
        !c.is_empty() && (file_name.contains(&c) || path.to_lowercase().contains(&c))
    })
}

/// 持锁者是当前打开剪贴板的程序，可以与写入内容的来源不同。
pub unsafe fn clipboard_owner_name() -> Option<String> {
    let hwnd = GetOpenClipboardWindow().ok()?;
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return Some("PID 未知".into());
    }
    Some(super::processes::pid_exe_path(pid).unwrap_or_else(|| format!("PID {pid}")))
}

pub(crate) fn busy_message(holder: Option<&str>) -> String {
    let name = holder
        .and_then(|path| path.rsplit(['\\', '/']).next())
        .unwrap_or("其他程序");
    let label = match name.to_ascii_lowercase().as_str() {
        "gameviewer.exe" => "UU 远程主控端",
        "gameviewerserver.exe" => "UU 远程被控端",
        _ => name,
    };
    format!("系统剪贴板正被「{label}」占用")
}

#[cfg(test)]
#[path = "clipboard_contention_tests.rs"]
mod contention_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_screenshot_is_single_use_and_bound_to_one_sequence() {
        *PENDING_SCREENSHOT.lock().unwrap() = Some((103, vec![7, 8, 9]));
        assert!(take_screenshot(102).is_none());
        assert_eq!(take_screenshot(103), Some(vec![7, 8, 9]));
        assert!(take_screenshot(103).is_none());
    }

    #[test]
    fn replay_requires_recent_unowned_notification_without_copy_gesture() {
        let soon = Duration::from_millis(600);
        for screenshot in [false, true] {
            assert!(is_replay_candidate(42, 42, soon, screenshot));
            assert!(!is_replay_candidate(42, 0, soon, screenshot));
            assert!(!is_replay_candidate(0, 0, soon, screenshot));
            assert!(!is_replay_candidate(43, 42, soon, screenshot));
        }
        assert!(!is_replay_candidate(42, 42, Duration::from_millis(2001), false));
        assert!(is_replay_candidate(42, 42, Duration::from_millis(4030), true));
        assert!(!is_replay_candidate(42, 42, Duration::from_millis(5001), true));
    }

    #[test]
    fn clipboard_helper_protocol_round_trips_text_files_and_image() {
        let expected = HelperRead::Content((
            Some("clipboard text".into()),
            Some("<b>rich</b>".into()),
            vec![r"C:\Temp\sample.txt".into()],
            Some(vec![0, 1, 2, 255]),
        ));
        let encoded = encode_helper_result(&expected).unwrap();
        match decode_helper_result(&encoded).unwrap() {
            HelperRead::Content((text, html, files, png)) => {
                assert_eq!(text.as_deref(), Some("clipboard text"));
                assert_eq!(html.as_deref(), Some("<b>rich</b>"));
                assert_eq!(files, vec![r"C:\Temp\sample.txt"]);
                assert_eq!(png.as_deref(), Some(&[0, 1, 2, 255][..]));
            }
            _ => panic!("expected clipboard content"),
        }
    }

    #[test]
    fn clipboard_helper_protocol_rejects_truncated_or_oversized_file_lists() {
        let encoded = encode_helper_result(&HelperRead::Retry).unwrap();
        assert!(matches!(decode_helper_result(&encoded), Ok(HelperRead::Retry)));
        assert!(decode_helper_result(&encoded[..encoded.len() - 1]).is_err());

        let mut too_many = CLIPBOARD_HELPER_MAGIC.to_vec();
        too_many.push(1);
        too_many.extend_from_slice(&[0, 0]);
        too_many.extend_from_slice(&((crate::clipboard::files_meta::MAX_FILES as u32) + 1).to_le_bytes());
        assert!(decode_helper_result(&too_many).is_err());
    }

    #[test]
    fn transient_read_failure_retries_instead_of_acknowledging_the_sequence() {
        assert!(matches!(
            ClipboardSnapshot {
                read_failed: true,
                ..Default::default()
            }
            .for_capture(None),
            CaptureRead::Retry
        ));
        assert!(matches!(
            ClipboardSnapshot::default().for_capture(None),
            CaptureRead::Ignored
        ));
        let text = "plain fallback\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let snapshot = ClipboardSnapshot {
            text: Some(text),
            read_failed: true,
            ..Default::default()
        };
        match snapshot.for_capture(None) {
            CaptureRead::Content { data, .. } => {
                assert_eq!(data.0.as_deref(), Some("plain fallback"))
            }
            _ => panic!("a readable format must survive failure of another format"),
        }
    }

    #[test]
    fn clipboard_retry_attempts_are_bounded_per_sequence() {
        let mut retries = std::collections::HashMap::new();
        for attempt in 1..=MAX_CLIPBOARD_RETRIES {
            assert_eq!(record_retry_attempt(&mut retries, 7), Some(attempt));
        }
        assert_eq!(record_retry_attempt(&mut retries, 7), None);
        assert!(retries.get(&7).unwrap().exhausted_until.is_some());
        assert_eq!(record_retry_attempt(&mut retries, 7), None);
        assert_eq!(record_retry_attempt(&mut retries, 8), Some(1));
    }

    #[test]
    fn transient_locks_recover_quickly_and_sustained_locks_back_off() {
        assert_eq!(watchdog_delay_ms(None), WATCHDOG_INTERVAL_MS);
        assert_eq!(watchdog_delay_ms(Some(Duration::ZERO)), 50);
        assert_eq!(watchdog_delay_ms(Some(Duration::from_millis(150))), 150);
        assert_eq!(watchdog_delay_ms(Some(Duration::from_secs(1))), 500);
        assert_eq!(watchdog_delay_ms(Some(Duration::from_secs(20))), RECOVERY_POLL_MS);
    }

    #[test]
    fn newer_copy_is_requeued_when_the_previous_read_releases_its_slot() {
        let now = Instant::now();
        let mut tasks = Vec::new();
        assert!(reserve_capture(&mut tasks, 41, now));
        assert!(!reserve_capture(&mut tasks, 42, now));
        tasks.clear();
        assert!(needs_follow_up(41, 42, 40));
        assert!(reserve_capture(&mut tasks, 42, now));
        assert!(!needs_follow_up(41, 42, 42));
        assert!(!needs_follow_up(41, 41, 40));
        assert!(!needs_follow_up(41, 0, 40));
    }

    #[test]
    fn overdue_capture_does_not_block_a_new_sequence() {
        let now = Instant::now();
        let mut tasks = Vec::new();
        assert!(reserve_capture(&mut tasks, 1, now));
        assert!(!reserve_capture(
            &mut tasks,
            2,
            now + Duration::from_secs(1)
        ));
        assert!(!reserve_capture(
            &mut tasks,
            1,
            now + Duration::from_secs(16)
        ));
        assert!(reserve_capture(
            &mut tasks,
            2,
            now + Duration::from_secs(16)
        ));
        tasks.retain(|task| task.seq != 1);
        assert_eq!(tasks[0].seq, 2);
        assert!(!reserve_capture(
            &mut tasks,
            3,
            now + Duration::from_secs(17)
        ));
        assert!(reserve_capture(
            &mut tasks,
            3,
            now + Duration::from_secs(32)
        ));
        assert!(reserve_capture(
            &mut tasks,
            4,
            now + Duration::from_secs(48)
        ));
        assert!(!reserve_capture(
            &mut tasks,
            5,
            now + Duration::from_secs(64)
        ));
    }

    #[test]
    fn non_uu_sources_are_allowed_unless_explicitly_filtered() {
        for path in [
            r"C:\Program Files\AnyDesk\AnyDesk.exe", r"C:\Windows\system32\mstsc.exe",
            r"C:\安装\向日葵\SunloginClient.exe", "向日葵.exe", "ToDesk.exe", "ToDesk_Service.exe",
            "teamviewer.exe", "rustdesk.exe", "mstscax.exe", "rdpclip.exe", "msrdc.exe",
            "parsec.exe", "ultraviewer.exe", "splashtop.exe", "MyGameViewer.exe",
            "GameViewerEditor.exe", r"C:\GameViewer\notepad.exe",
        ] {
            assert!(!should_filter_process(Some(path), &[]), "{path}");
        }
        assert!(should_filter_process(Some("ToDesk.exe"), &["ToDesk".into()]));
        assert!(!should_filter_process(None, &["AnyDesk".into()]));
    }

    #[test]
    fn filter_custom() {
        assert!(should_filter_process(
            Some(r"D:\Tools\mygame.exe"),
            &["MyGame".into()]
        ));
        assert!(should_filter_process(
            Some(r"D:\Tools\foo.exe"),
            &["foo.exe".into()]
        ));
        assert!(!should_filter_process(
            Some(r"D:\Tools\bar.exe"),
            &["mygame".into()]
        ));
    }

    #[test]
    fn custom_filter_still_matches_substring_in_path() {
        assert!(should_filter_process(Some(r"C:\x\private\example.exe"), &["private".into()]));
    }

    #[test]
    fn filter_uu_clipboard_sources_by_executable() {
        for name in [
            r"D:\Netease\GameViewer\bin\GAMEVIEWER.EXE",
            "GameViewerServer.exe",
            "GameViewerService.exe",
            "GameViewerLauncher.exe",
            "GameViewerHealthd.exe",
            "uuyc-cli.exe",
            "uuyc-mux.exe",
        ] {
            assert!(should_filter_process(Some(name), &[]), "{name}");
        }
    }

    #[test]
    fn lock_holder_is_independent_of_source_filter() {
        let wsl = r"C:\Program Files\WSL\msrdc.exe";
        assert!(!should_filter_process(Some(wsl), &[]));
        assert!(should_filter_process(Some(wsl), &["msrdc.exe".into()]));
        assert!(busy_message(Some(wsl)).contains("msrdc.exe"));
        assert!(busy_message(Some("ToDesk_Service.exe")).contains("ToDesk_Service.exe"));
        assert!(
            busy_message(Some(r"C:\Netease\GameViewer\bin\GameViewer.exe")).contains("UU 远程主控端")
        );
        assert!(busy_message(Some("GAMEVIEWERSERVER.EXE")).contains("UU 远程被控端"));
    }
}
