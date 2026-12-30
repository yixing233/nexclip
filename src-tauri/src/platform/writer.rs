//! 剪贴板写入:专用线程 + 有限重试短暂的 OpenClipboard 冲突。
//!
//! 约束(旧版 ClipboardWriter 踩坑):SetClipboardData 是跨进程 OLE 调用、
//! 无超时,绝不能在 GUI 线程直接调用。回写历史条目时记录序列号,
//! 监听端据此跳过回写。所有权移交系统,无需保活。

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::{monitor, ClipboardGuard};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HGLOBAL, HANDLE};
use windows::Win32::System::DataExchange::{
    EmptyClipboard, GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::Ole::CF_UNICODETEXT;

/// 写入载荷(与 HistoryItem 内容一一对应)。
#[derive(Debug, Clone)]
pub enum WritePayload {
    /// 文本 + 可选 HTML 片段(CF_HTML)
    Text { text: String, html: Option<String> },
    /// 文件/文件夹路径(CF_HDROP,复制语义)
    Files(Vec<String>),
    /// PNG 字节(同时写 PNG 与 CF_DIB 两种格式,最大化兼容)
    Image { png: Vec<u8> },
    /// 截图和贴图额外提供文件格式。同步和历史回放仍沿用 Image。
    Screenshot { png: Vec<u8>, dib: Option<Vec<u8>>, source_path: Option<String> },
}

/// 只有确认尚未打开剪贴板时，手动粘贴才可以选择直接输入。
pub(super) enum WriteOutcome {
    Written(u32),
    Busy(String),
}

impl WriteOutcome {
    fn require_written(self) -> Result<(), String> {
        match self {
            Self::Written(_) => Ok(()),
            Self::Busy(message) => Err(message),
        }
    }
}

struct Job {
    payload: WritePayload,
    skip_capture: bool,
    initial_seq: u32,
    remote_session: Option<u64>,
    reply: mpsc::Sender<Result<WriteOutcome, String>>,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

impl Job {
    fn expired(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst) || Instant::now() >= self.deadline
            || self.remote_session.is_some_and(|s| s != crate::sync::engine::session_id())
    }
}

static WRITER_TX: OnceLock<Sender<Job>> = OnceLock::new();
/// 共享接收端:写入线程卡死后,由新线程接管队列继续消费
static WRITER_RX: OnceLock<Arc<Mutex<mpsc::Receiver<Job>>>> = OnceLock::new();
/// 写入线程世代:submit 超时且世代未变才重生(防多个超时请求重复重生)
static WRITER_GEN: AtomicU64 = AtomicU64::new(0);
static WORKERS: AtomicUsize = AtomicUsize::new(0);

const HISTORY_WRITE_MARKER_LIMIT: usize = 128;
const HISTORY_WRITE_MARKER_TTL: Duration = Duration::from_secs(120);
const CLEAR_HELPER_ARG: &str = "--nexclip-clipboard-clear";
const MAX_CLEAR_TEXT_BYTES: usize = 8192;
const MAX_CLEAR_HELPER_STDOUT_BYTES: u64 = 8;
const CLEAR_HELPER_CLEARED: u8 = b'C';
const CLEAR_HELPER_RETRY: u8 = b'T';
const CLEAR_HELPER_ERROR: u8 = b'E';

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClearHelperStatus {
    Cleared,
    Retry,
    Error,
}

impl ClearHelperStatus {
    fn as_byte(self) -> u8 {
        match self {
            Self::Cleared => CLEAR_HELPER_CLEARED,
            Self::Retry => CLEAR_HELPER_RETRY,
            Self::Error => CLEAR_HELPER_ERROR,
        }
    }

    fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            CLEAR_HELPER_CLEARED => Some(Self::Cleared),
            CLEAR_HELPER_RETRY => Some(Self::Retry),
            CLEAR_HELPER_ERROR => Some(Self::Error),
            _ => None,
        }
    }
}

/// 历史条目内部回写的剪贴板序列号。保留近期多个值，避免监听去抖或并发写入
/// 覆盖单一“最近序列号”，导致应用自身粘贴被重新捕获并置顶。
#[derive(Default)]
struct HistoryWriteRegistry {
    entries: VecDeque<(u32, Instant)>,
}

impl HistoryWriteRegistry {
    fn prune(&mut self, now: Instant) {
        self.entries
            .retain(|(_, written_at)| now.duration_since(*written_at) <= HISTORY_WRITE_MARKER_TTL);
    }

    fn remember_at(&mut self, seq: u32, now: Instant) {
        if seq == 0 {
            return;
        }
        self.prune(now);
        self.entries.retain(|(known, _)| *known != seq);
        self.entries.push_back((seq, now));
        while self.entries.len() > HISTORY_WRITE_MARKER_LIMIT {
            self.entries.pop_front();
        }
    }

    fn contains_at(&mut self, seq: u32, now: Instant) -> bool {
        self.prune(now);
        seq != 0 && self.entries.iter().any(|(known, _)| *known == seq)
    }
}

static HISTORY_WRITE_SEQUENCES: OnceLock<Mutex<HistoryWriteRegistry>> = OnceLock::new();

// 应用路径仅在本进程内传给监听线程，不能放进可被其他应用读取的剪贴板格式。
static SCREENSHOT_SOURCE: Mutex<Option<(u32, String)>> = Mutex::new(None);

fn remember_screenshot_source(payload: &WritePayload, seq: u32) {
    let mut source = SCREENSHOT_SOURCE.lock().unwrap_or_else(|p| p.into_inner());
    *source = match payload {
        WritePayload::Screenshot { source_path: Some(path), .. } if seq != 0 => Some((seq, path.clone())),
        _ => None,
    };
}

pub(super) fn screenshot_source(seq: u32, owned_by_writer: bool) -> Option<String> {
    if !owned_by_writer {
        return None;
    }
    SCREENSHOT_SOURCE.lock().unwrap_or_else(|p| p.into_inner())
        .as_ref().filter(|(written, _)| *written == seq).map(|(_, path)| path.clone())
}

fn history_marker_format() -> u32 {
    static FORMAT: OnceLock<u32> = OnceLock::new();
    *FORMAT.get_or_init(|| unsafe { register_format("NexClip.HistoryPlayback") })
}

pub(super) fn marked_history_playback(owner: windows::Win32::Foundation::HWND) -> bool {
    !owner.is_invalid() && owner == monitor::listener_window()
        && unsafe { IsClipboardFormatAvailable(history_marker_format()).is_ok() }
}

fn remember_history_write(seq: u32) {
    let registry = HISTORY_WRITE_SEQUENCES.get_or_init(Default::default);
    registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remember_at(seq, Instant::now());
}

pub(crate) fn is_history_write(seq: u32) -> bool {
    let registry = HISTORY_WRITE_SEQUENCES.get_or_init(Default::default);
    registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains_at(seq, Instant::now())
}

/// 启动写入线程。
pub fn start() {
    let (tx, rx) = mpsc::channel::<Job>();
    let _ = WRITER_TX.set(tx);
    let _ = WRITER_RX.set(Arc::new(Mutex::new(rx)));
    WRITER_GEN.store(1, Ordering::SeqCst);
    spawn_writer(1);
}

/// 生成一个写入线程(recv 在锁内、write 在锁外,卡死的线程不阻塞接管者)。
fn spawn_writer(generation: u64) {
    let Some(rx) = WRITER_RX.get() else { return };
    WORKERS.fetch_add(1, Ordering::SeqCst);
    let rx = rx.clone();
    std::thread::Builder::new()
        .name("clipboard-writer".into())
        .spawn(move || {
            struct WorkerGuard;
            impl Drop for WorkerGuard {
                fn drop(&mut self) {
                    WORKERS.fetch_sub(1, Ordering::SeqCst);
                }
            }
            let _guard = WorkerGuard;
            loop {
                if WRITER_GEN.load(Ordering::SeqCst) != generation {
                    return;
                }
                let job = { rx.lock().unwrap_or_else(|p| p.into_inner()).recv() };
                match job {
                    Ok(mut job) => {
                        if WRITER_GEN.load(Ordering::SeqCst) != generation {
                            if let Some(tx) = WRITER_TX.get() {
                                let _ = tx.send(job);
                            }
                            return;
                        }
                        let result = if job.expired() {
                            Err("写入请求已过期".into())
                        } else {
                            unsafe { write(&mut job) }
                        };
                        let _ = job.reply.send(result);
                    }
                    Err(_) => return,
                }
            }
        })
        .expect("剪贴板写入线程启动失败");
}

/// 提交一次写入,阻塞等待结果(带超时兜底,防止剪贴板被独占时调用方卡死)。
pub fn submit(payload: WritePayload, timeout_ms: u64) -> Result<(), String> {
    enqueue(payload, timeout_ms, false, None, None)?.require_written()
}

/// 写回已有历史或已入库的远端内容,监听端不重复记录这次系统剪贴板写入。
pub fn submit_history(payload: WritePayload, timeout_ms: u64) -> Result<(), String> {
    enqueue(payload, timeout_ms, true, None, None)?.require_written()
}

pub(crate) fn submit_remote(payload: WritePayload, seq: u32, session: u64) -> Result<(), String> {
    enqueue(payload, 3000, true, Some(seq), Some(session))?.require_written()
}

/// Use the sequence observed by the reader, including the time spent checking history.
pub(crate) fn restore_if_unchanged(payload: WritePayload, observed_seq: u32) -> Result<u32, String> {
    let timeout = if matches!(payload, WritePayload::Text { .. }) { 1000 } else { 5000 };
    match enqueue(payload, timeout, true, Some(observed_seq), None)? {
        WriteOutcome::Written(seq) => Ok(seq),
        WriteOutcome::Busy(message) => Err(message),
    }
}

pub(super) fn submit_for_paste(payload: WritePayload) -> Result<WriteOutcome, String> {
    enqueue(payload, 3000, true, None, None)
}

fn enqueue(
    payload: WritePayload,
    timeout_ms: u64,
    skip_capture: bool,
    observed_seq: Option<u32>,
    remote_session: Option<u64>,
) -> Result<WriteOutcome, String> {
    let tx = WRITER_TX.get().ok_or("写入线程未启动")?;
    let gen_before = WRITER_GEN.load(Ordering::SeqCst);
    let (reply_tx, reply_rx) = mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    tx.send(Job {
        payload,
        skip_capture,
        initial_seq: observed_seq.unwrap_or_else(|| unsafe { GetClipboardSequenceNumber() }),
        remote_session,
        reply: reply_tx,
        deadline: Instant::now() + Duration::from_millis(timeout_ms),
        cancelled: cancelled.clone(),
    })
    .map_err(|_| "写入线程已退出")?;
    match reply_rx.recv_timeout(std::time::Duration::from_millis(timeout_ms)) {
        Ok(r) => r,
        Err(_) => {
            cancelled.store(true, Ordering::SeqCst);
            // 超时:写入线程可能已卡死在 SetClipboardData 等跨进程调用里。
            // 世代未变(没有其他请求重生过)→ 生成新线程接管队列;旧线程留在
            // 内核等 owner 唤醒或进程退出释放剪贴板(强杀会泄漏打开的句柄)。
            if WORKERS.load(Ordering::SeqCst) < 3
                && WRITER_GEN
                    .compare_exchange(
                        gen_before,
                        gen_before + 1,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    )
                    .is_ok()
            {
                log::warn!("剪贴板写入线程 {timeout_ms}ms 无响应,重生写入线程接管队列");
                spawn_writer(gen_before + 1);
            }
            Err("写入超时(剪贴板可能被其他程序独占)".into())
        }
    }
}

// BUSY is a watchdog sample, not proof that the clipboard is still locked.
// Retry only acquisition. Once EmptyClipboard runs, a job must never be replayed.
pub(super) fn open_for_write(
    initial_seq: u32,
    expired: impl Fn() -> bool,
) -> Result<Option<ClipboardGuard>, String> {
    for delay in [0, 8, 16, 32] {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        if expired() {
            return Err("写入请求已过期".into());
        }
        if unsafe { GetClipboardSequenceNumber() } != initial_seq {
            return Err("等待期间剪贴板内容已更新，请重试".into());
        }
        if let Some(guard) = ClipboardGuard::try_open() {
            return Ok(Some(guard));
        }
    }
    Ok(None)
}

unsafe fn write(job: &mut Job) -> Result<WriteOutcome, String> {
    // Filesystem checks and image decoding happen before taking the global clipboard lock.
    let started = Instant::now();
    let mut prepared = prepare(&mut job.payload)?;
    let prepared_at = Instant::now();
    let guard = open_for_write(job.initial_seq, || job.expired())?;
    if job.expired() {
        return Err("写入请求已过期".into());
    }
    let Some(_guard) = guard else {
        let holder = monitor::clipboard_owner_name();
        let message = monitor::busy_message(holder.as_deref());
        log::warn!("剪贴板写入等待超时，{message}");
        return Ok(WriteOutcome::Busy(message));
    };
    let mut written_seq = commit_if_unchanged(job.initial_seq, GetClipboardSequenceNumber(), || {
        write_locked(&prepared)
    })?;
    if job.skip_capture {
        // A synthesized format can change the sequence again while a paste target reads it.
        // Keep the marker and the data under the same clipboard lock.
        if set_data(history_marker_format(), &[1]).is_ok() { written_seq = GetClipboardSequenceNumber(); }
        remember_history_write(written_seq);
    }
    remember_screenshot_source(&job.payload, written_seq);
    // Windows may publish the final clipboard sequence while CloseClipboard runs.
    // After releasing the lock, only trust a changed sequence if our
    // listener window is still the owner. That keeps a racing external copy recordable.
    drop(_guard);
    if monitor::is_busy() {
        monitor::recheck_occupancy();
    }
    let committed_seq = GetClipboardSequenceNumber();
    let still_owned_by_writer =
        GetClipboardOwner().is_ok_and(|owner| owner == monitor::listener_window());
    if still_owned_by_writer && committed_seq != written_seq {
        if job.skip_capture {
            remember_history_write(committed_seq);
        }
        remember_screenshot_source(&job.payload, committed_seq);
    }
    let validation_seq = committed_sequence(written_seq, committed_seq, still_owned_by_writer);
    if matches!(job.payload, WritePayload::Screenshot { .. }) && started.elapsed() >= Duration::from_millis(250) {
        log::info!("[截图计时] 准备剪贴板: {:?}, 系统写入: {:?}", prepared_at - started, prepared_at.elapsed());
    }
    if still_owned_by_writer && !job.skip_capture && matches!(job.payload, WritePayload::Screenshot { .. }) {
        // PNG is the first format. Only reuse it when Windows actually accepted it.
        if let Some((format, png)) = prepared.first_mut() {
            if IsClipboardFormatAvailable(*format).is_ok() {
                monitor::queue_screenshot(validation_seq, std::mem::take(png));
            }
        }
    }
    Ok(WriteOutcome::Written(validation_seq))
}

// Called with the clipboard locked, immediately before EmptyClipboard.
fn commit_if_unchanged(
    expected: u32,
    current: u32,
    commit: impl FnOnce() -> Result<u32, String>,
) -> Result<u32, String> {
    if current != expected {
        return Err("等待期间剪贴板内容已更新，请重试".into());
    }
    commit()
}

fn committed_sequence(written_seq: u32, committed_seq: u32, still_owned_by_writer: bool) -> u32 {
    if committed_seq == written_seq || still_owned_by_writer {
        committed_seq
    } else {
        // Another process replaced the clipboard after our write. Keep the original
        // sequence so paste::inject detects the race and cancels instead of pasting it.
        written_seq
    }
}

fn normalized_clear_text(text: &str) -> &str {
    text.trim_end_matches(['\0', '\r', '\n'])
}

fn should_clear_sensitive_clipboard(
    expected_seq: u32,
    current_seq: u32,
    expected_text: &str,
    current_text: &str,
) -> bool {
    if expected_seq == 0 || current_seq != expected_seq {
        return false;
    }
    let expected = normalized_clear_text(expected_text);
    !expected.is_empty() && expected == normalized_clear_text(current_text)
}

/// 只有系统剪贴板序列号和文本内容都保持不变时才清空，防止误删随后复制的新内容。
pub(crate) fn clear_clipboard_if_unchanged(
    expected_seq: u32,
    expected_text: &str,
) -> Result<bool, String> {
    let expected = normalized_clear_text(expected_text);
    if expected_seq == 0 || expected.is_empty() || monitor::is_busy() {
        return Ok(false);
    }
    if expected.len() > MAX_CLEAR_TEXT_BYTES {
        return Err("敏感剪贴板清除文本超出长度上限".into());
    }
    if unsafe { GetClipboardSequenceNumber() } != expected_seq {
        return Ok(false);
    }
    let sequence = expected_seq.to_string();
    let output = match super::run_clipboard_child(
        &[CLEAR_HELPER_ARG, &sequence],
        Some(expected.as_bytes()),
        MAX_CLEAR_HELPER_STDOUT_BYTES,
    ) {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => return Ok(false),
        Err(error) => return Err(format!("启动敏感剪贴板清除子进程失败: {error}")),
    };
    match decode_clear_helper_status(&output)? {
        ClearHelperStatus::Cleared => Ok(true),
        ClearHelperStatus::Retry => Ok(false),
        ClearHelperStatus::Error => Err("敏感剪贴板清除子进程报告异常".into()),
    }
}

fn parse_clear_helper_text(bytes: &[u8]) -> Option<&str> {
    if bytes.len() > MAX_CLEAR_TEXT_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let normalized = normalized_clear_text(text);
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

/// 由 main.rs 在独立子进程中调用；敏感文本只通过 stdin 传入。
pub fn run_clipboard_clear_helper(expected_seq: u32) -> i32 {
    let status = clear_clipboard_in_helper(expected_seq);
    match write_clear_helper_status(status) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

fn clear_clipboard_in_helper(expected_seq: u32) -> ClearHelperStatus {
    if expected_seq == 0 {
        return ClearHelperStatus::Error;
    }
    let mut input = Vec::new();
    let stdin = std::io::stdin();
    if stdin
        .lock()
        .take((MAX_CLEAR_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut input)
        .is_err()
    {
        return ClearHelperStatus::Error;
    }
    let Some(expected) = parse_clear_helper_text(&input) else {
        return ClearHelperStatus::Error;
    };
    // 子进程没有监听窗口，ClipboardGuard 以 NULL owner 打开剪贴板；
    // 清空后 GetClipboardOwner 为 NULL，而主进程路径会保留监听窗口 owner。
    let Some(_guard) = ClipboardGuard::try_open() else {
        return ClearHelperStatus::Retry;
    };
    unsafe {
        if GetClipboardSequenceNumber() != expected_seq {
            return ClearHelperStatus::Retry;
        }
        let Some(current_text) = read_clipboard_text_locked() else {
            return ClearHelperStatus::Retry;
        };
        if !should_clear_sensitive_clipboard(
            expected_seq,
            GetClipboardSequenceNumber(),
            expected,
            &current_text,
        ) {
            return ClearHelperStatus::Retry;
        }
        match EmptyClipboard() {
            Ok(()) => ClearHelperStatus::Cleared,
            Err(_) => ClearHelperStatus::Error,
        }
    }
}

fn write_clear_helper_status(status: ClearHelperStatus) -> std::io::Result<()> {
    let stdout = std::io::stdout();
    stdout.lock().write_all(&[status.as_byte()])
}

fn decode_clear_helper_status(bytes: &[u8]) -> Result<ClearHelperStatus, String> {
    let [status] = bytes else {
        return Err("敏感剪贴板清除子进程返回状态长度异常".into());
    };
    ClearHelperStatus::from_byte(*status).ok_or_else(|| "敏感剪贴板清除子进程返回无效状态".into())
}

unsafe fn read_clipboard_text_locked() -> Option<String> {
    if IsClipboardFormatAvailable(CF_UNICODETEXT.0 as u32).is_err() {
        return None;
    }
    let handle = GetClipboardData(CF_UNICODETEXT.0 as u32).ok()?;
    if handle.0.is_null() {
        return None;
    }
    let hglobal = HGLOBAL(handle.0);
    let size = GlobalSize(hglobal);
    if size < std::mem::size_of::<u16>() {
        return None;
    }
    let pointer = GlobalLock(hglobal);
    if pointer.is_null() {
        return None;
    }
    let units = std::slice::from_raw_parts(pointer as *const u16, size / 2);
    let end = units.iter().position(|unit| *unit == 0).unwrap_or(units.len());
    let text = String::from_utf16_lossy(&units[..end]);
    let _ = GlobalUnlock(hglobal);
    Some(text)
}

pub(super) unsafe fn screenshot_format() -> u32 {
    register_format("NexClip.Screenshot.File")
}

fn clean_clipboard_images(dir: &std::path::Path) {
    use std::fs;
    // 资源管理器异步读取文件。只清理本缓存中超过一天的旧副本。
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.strip_prefix("NexClip-")) else { continue };
        if path.extension().and_then(|s| s.to_str()) == Some("png")
            && uuid::Uuid::parse_str(id).is_ok()
            && entry.metadata().and_then(|m| m.modified()).ok()
                .and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() > 86400)
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn clipboard_png(png: &[u8], dir: &std::path::Path) -> std::io::Result<String> {
    use std::fs::{self, OpenOptions};
    fs::create_dir_all(dir)?;
    static LAST_CLEAN: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST_CLEAN.lock().unwrap_or_else(|p| p.into_inner());
    if last.is_none_or(|time| time.elapsed() >= Duration::from_secs(3600)) {
        let directory = dir.to_owned();
        *last = Some(Instant::now());
        let _ = std::thread::Builder::new().name("clipboard-image-cleanup".into())
            .spawn(move || clean_clipboard_images(&directory));
    }
    drop(last);
    let path = dir.join(format!("NexClip-{}.png", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new().create_new(true).write(true).open(&path)?;
    if let Err(error) = file.write_all(png) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path.to_string_lossy().into_owned())
}

fn prepare(payload: &mut WritePayload) -> Result<Vec<(u32, Vec<u8>)>, String> {
    match payload {
        WritePayload::Text { text, html } => {
            // CF_UNICODETEXT:UTF-16 + 终止符
            let mut utf16: Vec<u16> = text.encode_utf16().collect();
            utf16.push(0);
            let bytes: Vec<u8> = utf16.iter().flat_map(|c| c.to_le_bytes()).collect();
            let mut formats = vec![(CF_UNICODETEXT.0 as u32, bytes)];
            // CF_HTML("HTML Format")
            if let Some(fragment) = html {
                if !fragment.is_empty() {
                    let cf = unsafe { register_format("HTML Format") };
                    let cf_html = crate::clipboard::html_format::create_html_format(fragment);
                    formats.push((cf, cf_html.into_bytes()));
                }
            }
            Ok(formats)
        }
        WritePayload::Files(paths) => {
            // 先过滤存活路径与 EmptyClipboard 的顺序很关键:全部失效时必须
            // 保持剪贴板原内容不变,所以 exists 检查要在清空之前完成。
            let alive: Vec<String> = paths
                .iter()
                .filter(|p| std::path::Path::new(p.as_str()).exists())
                .cloned()
                .collect();
            if alive.is_empty() {
                return Err("文件已全部不存在,保留剪贴板原内容".into());
            }
            Ok(vec![(15, hdrop_bytes(&alive))])
        }
        WritePayload::Image { png } => {
            let dib = png_to_dib(png)?;
            Ok(vec![(unsafe { register_format("PNG") }, std::mem::take(png)), (8, dib)])
        }
        WritePayload::Screenshot { png, dib, .. } => {
            let dib = match dib.take() {
                Some(dib) => dib,
                None => png_to_dib(png)?,
            };
            let dir = std::env::temp_dir().join("NexClip").join("clipboard-images");
            let file = clipboard_png(png, &dir);
            let mut formats = vec![(unsafe { register_format("PNG") }, std::mem::take(png)), (8, dib)];
            match file {
                Ok(path) => {
                    formats.push((unsafe { screenshot_format() }, vec![1]));
                    formats.push((15, hdrop_bytes(&[path])));
                }
                Err(error) => log::warn!("无法生成临时 PNG，仅复制图片: {error}"),
            }
            Ok(formats)
        }
    }
}

unsafe fn write_locked(formats: &[(u32, Vec<u8>)]) -> Result<u32, String> {
    EmptyClipboard().map_err(|e| e.to_string())?;
    let mut written = false;
    let mut last_error = String::new();
    for (format, bytes) in formats {
        match set_data(*format, bytes) {
            Ok(()) => written = true,
            Err(e) => last_error = e,
        }
    }
    if !written {
        return Err(last_error);
    }
    let seq = GetClipboardSequenceNumber();
    Ok(seq)
}

/// 把字节块放入剪贴板(GlobalAlloc + SetClipboardData,所有权移交系统)。
unsafe fn set_data(format: u32, bytes: &[u8]) -> Result<(), String> {
    let hglobal = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1))
        .map_err(|e| format!("GlobalAlloc 失败: {e}"))?;
    let ptr = GlobalLock(hglobal);
    if ptr.is_null() {
        let _ = windows::Win32::Foundation::GlobalFree(hglobal);
        return Err("GlobalLock 失败".into());
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
    let _ = GlobalUnlock(hglobal);
    if SetClipboardData(format, HANDLE(hglobal.0)).is_err() {
        let _ = windows::Win32::Foundation::GlobalFree(hglobal);
        return Err("SetClipboardData 失败".into());
    }
    Ok(())
}

unsafe fn register_format(name: &str) -> u32 {
    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    RegisterClipboardFormatW(PCWSTR(wide.as_ptr()))
}

/// CF_HDROP:DROPFILES 头 + 双 \0 结尾的宽字符路径列表(复制语义引用)。
/// CF_HDROP:DROPFILES 头 + 双 \0 结尾的宽字符路径列表(复制语义引用)。
/// 调用方负责过滤存活路径,这里不再做 exists 检查。
fn hdrop_bytes(paths: &[String]) -> Vec<u8> {
    // DROPFILES: pFiles(u32) + pt(8) + fNC(4) + fWide(4) = 20 字节
    let mut buf: Vec<u8> = Vec::with_capacity(20 + 512);
    buf.extend_from_slice(&20u32.to_le_bytes()); // pFiles offset
    buf.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    buf.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    buf.extend_from_slice(&0u32.to_le_bytes()); // fNC
    buf.extend_from_slice(&1u32.to_le_bytes()); // fWide = true
    for path in paths {
        for u in path.encode_utf16() {
            buf.extend_from_slice(&u.to_le_bytes());
        }
        buf.extend_from_slice(&0u16.to_le_bytes());
    }
    buf.extend_from_slice(&0u16.to_le_bytes()); // 双 \0 结束
    buf
}

/// PNG → CF_DIB(BITMAPINFOHEADER + BGRA 自底向上)。
fn png_to_dib(png: &[u8]) -> Result<Vec<u8>, String> {
    let rgba = image::load_from_memory(png).map_err(|e| e.to_string())?.into_rgba8();
    rgba_to_dib(&rgba, rgba.width(), rgba.height())
}

pub(crate) fn rgba_to_dib(rgba: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let size = w.checked_mul(h).and_then(|n| n.checked_mul(4));
    if rgba.is_empty() || size.map(|n| n as usize) != Some(rgba.len()) {
        return Err("位图尺寸无效".into());
    }
    // BITMAPINFOHEADER(40 字节) + 像素自底向上 BGRA
    let mut out = Vec::with_capacity(40 + rgba.len());
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes()); // 正值 = 自底向上
    out.extend_from_slice(&1u16.to_le_bytes()); // planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bpp
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&(rgba.len() as u32).to_le_bytes()); // 图像大小
    out.extend_from_slice(&0i32.to_le_bytes()); // XPPM
    out.extend_from_slice(&0i32.to_le_bytes()); // YPPM
    out.extend_from_slice(&0u32.to_le_bytes()); // 颜色数
    out.extend_from_slice(&0u32.to_le_bytes()); // 重要颜色
    for row in rgba.rchunks_exact(w as usize * 4) {
        out.extend_from_slice(row);
    }
    let pixels = &mut out[40..];
    let mut i = 0;
    #[allow(clippy::manual_swap, reason = "Slice swap adds substantial per-pixel overhead in debug builds")]
    while i < pixels.len() {
        let red = pixels[i];
        pixels[i] = pixels[i + 2];
        pixels[i + 2] = red;
        i += 4;
    }
    Ok(out)
}

/// 反向:DIB → PNG 字节(监听端读取 CF_DIB 用)。
pub fn dib_to_png(dib: &[u8]) -> Result<Vec<u8>, String> {
    use image::ImageDecoder;
    // The codec handles extended headers, palettes, bitfields and top-down DIBs.
    let mut decoder =
        image::codecs::bmp::BmpDecoder::new_without_file_header(std::io::Cursor::new(dib))
            .map_err(|e| e.to_string())?;
    decoder
        .set_limits(image::Limits::default())
        .map_err(|e| e.to_string())?;
    let img = image::DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(buf.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn take_clipboard_file(formats: &[(u32, Vec<u8>)]) -> Vec<u8> {
        assert_eq!(formats[3].0, 15);
        let path: Vec<u16> = formats[3].1[20..].chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]])).take_while(|v| *v != 0).collect();
        let path = String::from_utf16(&path).unwrap();
        let png = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        png
    }

    #[test]
    #[ignore = "Manual timing without modifying the system clipboard"]
    fn benchmark_screenshot_formats() {
        for (w, h) in [(1920, 1080), (3840, 2160)] {
            let img = image::RgbaImage::from_fn(w, h, |x, y| {
                image::Rgba([(x / 4) as u8, (y / 3) as u8, ((x ^ y) / 16) as u8, 255])
            });
            let start = Instant::now();
            let png = crate::screenshot::encode_png(&img).unwrap();
            let encode = start.elapsed();
            let dib = rgba_to_dib(&img, w, h).unwrap();
            eprintln!("{w}x{h} PNG={encode:?} DIB={:?}", start.elapsed() - encode);
            assert_eq!(png_to_dib(&png).unwrap(), dib);
            for limit in [1280, 1536] {
                let copy = img.clone();
                let started = Instant::now();
                let reduced = crate::screenshot::output_image(copy, limit);
                eprintln!("{w}x{h} resized to {:?} in {:?}", reduced.dimensions(), started.elapsed());
            }
            for _ in 0..3 {
                let start = Instant::now();
                let mut payload = crate::screenshot::clipboard_payload(&img, w, h, None).unwrap();
                let encoded = start.elapsed();
                let formats = prepare(&mut payload).unwrap();
                let elapsed = start.elapsed();
                eprintln!("{w}x{h} formats={encoded:?} prepare={:?} total={elapsed:?}", elapsed - encoded);
                assert!(take_clipboard_file(&formats) == png);
            }
        }
    }

    #[test]
    fn screenshot_source_follows_only_the_matching_writer_and_sequence() {
        let shot = |path: &str| WritePayload::Screenshot {
            png: vec![], dib: None, source_path: Some(path.to_string()),
        };
        let editor = r"C:\Apps\Editor.exe";
        let browser = r"C:\Apps\Browser.exe";
        remember_screenshot_source(&shot(editor), 101);
        assert_eq!(screenshot_source(101, true).as_deref(), Some(editor));
        assert_eq!(screenshot_source(101, false), None);
        assert_eq!(screenshot_source(102, true), None);
        // CloseClipboard 可能生成最终序列号；重复读取同一截图不应丢掉来源。
        remember_screenshot_source(&shot(editor), 102);
        assert!(monitor::should_filter_process(screenshot_source(102, true).as_deref(), &["Editor".into()]));
        assert_eq!(screenshot_source(102, true).as_deref(), Some(editor));
        remember_screenshot_source(&shot(browser), 103);
        assert_eq!(screenshot_source(102, true), None);
        assert_eq!(screenshot_source(103, true).as_deref(), Some(browser));
        remember_screenshot_source(&WritePayload::Image { png: vec![] }, 104);
        assert_eq!(screenshot_source(103, true), None);
        assert_eq!(screenshot_source(104, true), None);
    }

    #[test]
    fn screenshot_dib_preserves_alpha_and_reverses_scanlines() {
        let rgba = [1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 0, 10, 11, 12, 32];
        let dib = rgba_to_dib(&rgba, 2, 2).unwrap();
        assert_eq!(&dib[40..], &[9, 8, 7, 0, 12, 11, 10, 32, 3, 2, 1, 255, 6, 5, 4, 128]);
        assert!(rgba_to_dib(&rgba, 0, 2).is_err());
        assert!(rgba_to_dib(&rgba, u32::MAX, 2).is_err());
        assert!(rgba_to_dib(&rgba[..15], 2, 2).is_err());
        let mut shot = crate::screenshot::clipboard_payload(&rgba, 2, 2, None).unwrap();
        let formats = prepare(&mut shot).unwrap();
        assert_eq!(formats[1].1, dib);
        assert_eq!(image::load_from_memory(&formats[0].1).unwrap().into_rgba8().as_raw(), &rgba);
        assert_eq!(take_clipboard_file(&formats), formats[0].1);
    }

    #[test]
    fn screenshot_provides_identical_png_file_and_bitmap() {
        let png = crate::screenshot::encode_png(&image::RgbaImage::new(3, 2)).unwrap();
        let formats = prepare(&mut WritePayload::Screenshot {
            png: png.clone(), dib: None, source_path: Some(r"C:\Apps\Editor.exe".into()),
        }).unwrap();
        assert_eq!(formats.len(), 4);
        assert_eq!(formats[2].1, [1]);
        assert_eq!(formats[0].1, png);
        assert_eq!(formats[1].0, 8);
        assert_eq!(formats[2].0, unsafe { screenshot_format() });
        assert_eq!(take_clipboard_file(&formats), png);
        assert_eq!(prepare(&mut WritePayload::Image { png }).unwrap().len(), 2);
    }

    #[test]
    fn history_echo_registry_keeps_multiple_sequences_and_allows_external_copy() {
        let mut registry = HistoryWriteRegistry::default();
        let now = Instant::now();
        registry.remember_at(41, now);
        registry.remember_at(42, now);

        assert!(registry.contains_at(41, now));
        assert!(registry.contains_at(42, now));
        // Copying identical content from another app receives a new sequence.
        assert!(!registry.contains_at(43, now));
        assert!(!registry.contains_at(0, now));
    }

    #[test]
    fn history_echo_registry_expires_old_sequences() {
        let mut registry = HistoryWriteRegistry::default();
        let now = Instant::now();
        registry.remember_at(41, now);

        assert!(!registry.contains_at(41, now + HISTORY_WRITE_MARKER_TTL + Duration::from_secs(1)));
    }

    #[test]
    fn replay_restores_text_and_html_but_never_overwrites_a_third_copy() {
        let mut payload = WritePayload::Text {
            text: "新内容".into(),
            html: Some("<b>新内容</b>".into()),
        };
        let formats = prepare(&mut payload).unwrap();
        let mut clipboard = "old".to_string();
        let seq = commit_if_unchanged(42, 42, || {
            let units: Vec<u16> = formats[0].1.chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]])).take_while(|&v| v != 0).collect();
            clipboard = String::from_utf16(&units).unwrap();
            Ok(43)
        }).unwrap();
        assert_eq!(clipboard, "新内容");
        let raw = std::str::from_utf8(&formats[1].1).unwrap();
        assert_eq!(crate::clipboard::html_format::get_static_fragment(raw).as_deref(), Some("<b>新内容</b>"));
        assert!(commit_if_unchanged(42, seq, || panic!("newer copy must survive")).is_err());
    }

    #[test]
    fn clipboard_sequence_after_close_is_used_only_while_still_owned() {
        assert_eq!(committed_sequence(41, 42, true), 42);
        assert_eq!(committed_sequence(41, 41, false), 41);
        assert_eq!(committed_sequence(41, 42, false), 41);
    }

    #[test]
    fn sensitive_clear_requires_same_sequence_and_same_normalized_text() {
        assert!(should_clear_sensitive_clipboard(
            41,
            41,
            "验证码: 123456",
            "验证码: 123456\r\n"
        ));
        assert!(!should_clear_sensitive_clipboard(
            41,
            42,
            "验证码: 123456",
            "验证码: 123456"
        ));
        assert!(!should_clear_sensitive_clipboard(
            41,
            41,
            "验证码: 123456",
            "验证码: 654321"
        ));
        assert!(!should_clear_sensitive_clipboard(0, 0, "x", "x"));
        assert!(!should_clear_sensitive_clipboard(41, 41, "", ""));
    }

    #[test]
    fn clear_helper_status_protocol_rejects_unknown_or_malformed_results() {
        for status in [
            ClearHelperStatus::Cleared,
            ClearHelperStatus::Retry,
            ClearHelperStatus::Error,
        ] {
            assert_eq!(decode_clear_helper_status(&[status.as_byte()]), Ok(status));
        }
        assert!(decode_clear_helper_status(&[]).is_err());
        assert!(decode_clear_helper_status(&[b'C', b'T']).is_err());
        assert!(decode_clear_helper_status(&[b'X']).is_err());
    }

    #[test]
    fn clear_helper_text_validation_normalizes_and_bounds_stdin() {
        assert_eq!(
            parse_clear_helper_text("验证码: 123456\r\n\0".as_bytes()),
            Some("验证码: 123456")
        );
        assert!(parse_clear_helper_text(b"").is_none());
        assert!(parse_clear_helper_text(b"\r\n\0").is_none());
        assert!(parse_clear_helper_text(&[0xff, 0xfe]).is_none());
        assert!(parse_clear_helper_text(&vec![b'a'; MAX_CLEAR_TEXT_BYTES + 1]).is_none());
    }

    #[test]
    fn dib_extended_header_bitfields_are_decoded_at_the_correct_offset() {
        let mut dib = make_dib(1, 1, 32, false);
        let pixels = dib.split_off(40);
        dib[..4].copy_from_slice(&56u32.to_le_bytes());
        dib[16..20].copy_from_slice(&3u32.to_le_bytes());
        for mask in [0x00ff0000u32, 0x0000ff00, 0x000000ff, 0xff000000] {
            dib.extend_from_slice(&mask.to_le_bytes());
        }
        dib.extend_from_slice(&pixels);
        let png = dib_to_png(&dib).unwrap();
        assert_eq!(
            image::load_from_memory(&png)
                .unwrap()
                .to_rgba8()
                .get_pixel(0, 0)
                .0,
            [0, 0, 7, 255]
        );
    }

    #[test]
    fn cancelled_or_timed_out_job_is_not_eligible_to_write() {
        let (reply, _) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let mut job = Job {
            payload: WritePayload::Text {
                text: "hello".into(),
                html: None,
            },
            skip_capture: false,
            initial_seq: 0,
            remote_session: None,
            reply,
            deadline: Instant::now() + Duration::from_secs(1),
            cancelled: cancel.clone(),
        };
        assert!(!job.expired());
        job.remote_session = Some(crate::sync::engine::session_id().wrapping_add(1));
        assert!(job.expired());
        job.remote_session = None;
        cancel.store(true, Ordering::SeqCst);
        assert!(job.expired());
        cancel.store(false, Ordering::SeqCst);
        job.deadline = Instant::now() - Duration::from_secs(1);
        assert!(job.expired());
    }

    #[test]
    fn broken_image_is_rejected_before_clipboard_is_emptied() {
        assert!(prepare(&mut WritePayload::Image {
            png: b"invalid".to_vec()
        })
        .is_err());
    }

    fn make_dib(width: usize, height: usize, bpp: usize, bottom_up: bool) -> Vec<u8> {
        let mut d = Vec::new();
        d.extend_from_slice(&40u32.to_le_bytes());
        d.extend_from_slice(&(width as i32).to_le_bytes());
        d.extend_from_slice(
            &(if bottom_up {
                height as i32
            } else {
                -(height as i32)
            })
            .to_le_bytes(),
        );
        d.extend_from_slice(&1u16.to_le_bytes());
        d.extend_from_slice(&(bpp as u16).to_le_bytes());
        d.extend_from_slice(&0u32.to_le_bytes());
        d.extend_from_slice(&((width * height * 4) as u32).to_le_bytes());
        d.extend_from_slice(&0i32.to_le_bytes());
        d.extend_from_slice(&0i32.to_le_bytes());
        d.extend_from_slice(&0u32.to_le_bytes());
        d.extend_from_slice(&0u32.to_le_bytes());
        // 像素:第 y 行 → R = y, G = x%256, B = 7
        for yy in 0..height {
            let row_y = if bottom_up { height - 1 - yy } else { yy };
            for x in 0..width {
                if bpp == 32 {
                    d.push(7); // B
                    d.push((x % 256) as u8); // G
                    d.push(row_y as u8); // R
                    d.push(255); // A
                } else {
                    d.push(7);
                    d.push((x % 256) as u8);
                    d.push(row_y as u8);
                }
                while d.len() % 4 != 0 && x == width - 1 {
                    d.push(0); // 行尾对齐填充
                }
            }
        }
        d
    }

    #[test]
    fn dib_to_png_roundtrip_bottom_up() {
        let dib = make_dib(4, 3, 32, true);
        let png = dib_to_png(&dib).expect("转换失败");
        let img = image::load_from_memory(&png).expect("PNG 无效");
        let rgba = img.to_rgba8();
        assert_eq!(rgba.dimensions(), (4, 3));
        // bottom-up:DIB 第 yy 行存的是显示第 height-1-yy 行
        // png 第 0 行 ← DIB 第 2 行 → 显示第 0 行,R=0
        assert_eq!(rgba.get_pixel(0, 0).0, [0, 0, 7, 255]);
        // png 第 2 行 ← DIB 第 0 行 → 显示第 2 行,R=2,G=x%256
        assert_eq!(rgba.get_pixel(3, 2).0, [2, 3, 7, 255]);
    }

    #[test]
    fn dib_to_png_top_down() {
        let dib = make_dib(4, 3, 32, false);
        let png = dib_to_png(&dib).expect("转换失败");
        let img = image::load_from_memory(&png).expect("PNG 无效");
        let rgba = img.to_rgba8();
        // top-down:第 0 行 = DIB 第 0 行,R = 0
        assert_eq!(rgba.get_pixel(0, 0).0, [0, 0, 7, 255]);
    }

    #[test]
    fn dib_rejects_garbage() {
        assert!(dib_to_png(&[]).is_err());
        assert!(dib_to_png(&[0u8; 10]).is_err());
        assert!(dib_to_png(&make_dib(2, 2, 8, true)).is_err(), "8bpp 不支持");
    }

    #[test]
    fn hdrop_layout() {
        // DROPFILES 头 20 字节 + 宽路径 + 双 \0
        let mut buf: Vec<u8> = Vec::new();
        buf.extend_from_slice(&20u32.to_le_bytes());
        buf.extend_from_slice(&0i32.to_le_bytes());
        buf.extend_from_slice(&0i32.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        for u in "C:\\a.txt".encode_utf16() {
            buf.extend_from_slice(&u.to_le_bytes());
        }
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(buf[16..20].try_into().unwrap()), 1); // fWide
                                                                            // 尾部双 \0
        let n = buf.len();
        assert_eq!(&buf[n - 4..], &[0, 0, 0, 0]);
    }
}
