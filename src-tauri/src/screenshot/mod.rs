//! 截图会话管理（参考 flashot 架构）。
//!
//! 流程:热键触发 → xcap 截取全部显示器 → 冻结帧 PNG 存缓存 →
//! 每显示器一个透明覆盖窗(overlay-{id})渲染冻结屏 → 前端拖拽选区 →
//! 前端回报选区(显示器本地逻辑坐标) → Rust 裁剪合成标注层 → 复制/保存/贴图。
//!
//! DPI 要点:覆盖窗放置与裁剪全部使用物理像素;前端选区为逻辑坐标,
//! 乘以 scale_factor 转物理坐标(四舍五入 + clamp 到帧边界)。

pub mod scroll;
mod overlay;
pub mod win_block;
pub mod window_probe;
pub(crate) mod element_probe;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

use crate::settings;
use window_probe::screenshot_source_path;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

/// 冻结帧:单显示器的 RGBA 截图(物理像素)。
#[derive(Clone)]
pub struct FrozenFrame {
    pub monitor_id: u32,
    /// 覆盖窗获得焦点前的应用，随像素快照传递，不发送给 WebView。
    pub(crate) source_path: Option<String>,
    // 会话快照只复制引用，避免每次查询显示器都拷贝全部屏幕的像素。
    pub rgba: Arc<Vec<u8>>,
    pub width: u32,
    pub height: u32,
    /// 显示器 DPI 缩放(如 1.25/1.5)
    pub scale_factor: f64,
    /// 显示器左上角在虚拟桌面坐标系的物理坐标
    pub x: i32,
    pub y: i32,
}

/// 会话状态。
struct CaptureSession {
    frames: Vec<FrozenFrame>,
    /// 各显示器冻结帧 PNG(Fast 压缩,自定义协议直出,免磁盘 IO)
    pngs: Vec<(u32, Arc<Vec<u8>>)>,
}

/// 检测窗口 DTO(发给覆盖窗做悬停高亮/点击自动选区)。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WindowRectDto {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 发给覆盖窗的开始载荷。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStartPayload {
    /// 会话修订号(防旧事件串扰)
    pub revision: u64,
    pub monitor_id: u32,
    /// 冻结帧 URL(自定义协议 nexclip-frame 直出内存 PNG)
    pub frame_url: String,
    /// 冻结帧物理像素宽高
    pub frame_width: u32,
    pub frame_height: u32,
    /// 显示器物理矩形(虚拟桌面坐标系)
    pub monitor_x: i32,
    pub monitor_y: i32,
    pub monitor_width: u32,
    pub monitor_height: u32,
    pub scale_factor: f64,
    /// 可见顶层窗口矩形(虚拟桌面物理坐标)
    pub windows: Vec<WindowRectDto>,
}

/// 快速截图闪烁反馈载荷。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FlashPayload {
    pub monitor_id: u32,
    /// 闪烁区域(显示器本地物理坐标,None=整屏)
    pub rect: Option<(i32, i32, u32, u32)>,
    pub duration_ms: u64,
    /// 该显示器 DPI 缩放(前端物理→逻辑换算)
    pub scale_factor: f64,
}

static IN_SESSION: AtomicBool = AtomicBool::new(false);
static REVISION: AtomicU64 = AtomicU64::new(1);
static SESSION: Mutex<Option<CaptureSession>> = Mutex::new(None);
/// overlay 就绪握手:每会话待就绪的 monitor_id 集合
static PENDING_READY: Mutex<Option<Vec<u32>>> = Mutex::new(None);
static READY_CHANGED: Condvar = Condvar::new();

pub fn in_session() -> bool {
    IN_SESSION.load(Ordering::SeqCst)
}

/// GDI 捕获的 32bpp 数据 alpha 通道未定义(通常为 0),强制不透明。
/// 不修会导致冻结屏 PNG 全透明(前端看不到冻结效果,遮罩直接叠在真实桌面上)。
pub(crate) fn force_opaque(img: &mut image::RgbaImage) {
    // 直接按 RGBA 步长写 alpha，避免调试构建为每个像素构造迭代器项。
    let bytes: &mut [u8] = img.as_mut();
    let mut alpha = 3;
    while alpha < bytes.len() {
        bytes[alpha] = 255;
        alpha += 4;
    }
}

/// xcap Monitor → 冻结帧。xcap 的 x()/y() 是虚拟桌面物理坐标。
fn capture_frames(include_cursor: bool, foreground: HWND) -> Result<Vec<FrozenFrame>, String> {
    let source_path = screenshot_source_path(foreground);
    let cursor = include_cursor.then(crate::platform::app_icon::cursor_image).flatten();
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    if monitors.is_empty() {
        return Err("未找到可用显示器".into());
    }
    let mut frames = Vec::new();
    for (idx, m) in monitors.iter().enumerate() {
        let mut img = m.capture_image().map_err(|e| format!("截屏失败(显示器 {idx}): {e}"))?;
        force_opaque(&mut img);
        let scale = m.scale_factor().unwrap_or(1.0) as f64;
        let (mx, my) = match (m.x(), m.y()) {
            (Ok(x), Ok(y)) => (x as i32, y as i32),
            _ => (0, 0),
        };
        let (fw, fh) = (img.width(), img.height());
        if let Some((icon, x, y)) = &cursor {
            image::imageops::overlay(&mut img, icon, (x - mx) as i64, (y - my) as i64);
        }
        frames.push(FrozenFrame {
            monitor_id: idx as u32,
            source_path: source_path.clone(),
            rgba: Arc::new(img.into_raw()),
            width: fw,
            height: fh,
            scale_factor: scale,
            x: mx,
            y: my,
        });
    }
    Ok(frames)
}

/// 只关闭截图覆盖窗自身的 DWM 显隐动画，避免冻结画面随窗口缩放。
fn disable_overlay_transitions(window: &tauri::WebviewWindow) -> Result<(), String> {
    use windows::Win32::Foundation::{BOOL, HWND};
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};

    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let disabled = BOOL(1);
    unsafe {
        DwmSetWindowAttribute(
            HWND(hwnd.0),
            DWMWA_TRANSITIONS_FORCEDISABLED,
            std::ptr::from_ref(&disabled).cast(),
            std::mem::size_of::<BOOL>() as u32,
        )
    }
    .map_err(|e| e.to_string())
}

/// 确保每显示器一个隐藏覆盖窗(运行时创建,不进 tauri.conf.json)。
fn ensure_overlays(app: &AppHandle, frames: &[FrozenFrame]) -> Result<(), String> {
    for f in frames {
        let label = format!("overlay-{}", f.monitor_id);
        if app.get_webview_window(&label).is_some() {
            continue;
        }
        create_overlay(app, &label, PhysicalPosition::new(f.x, f.y), PhysicalSize::new(f.width, f.height))?;
    }
    Ok(())
}

fn create_overlay(
    app: &AppHandle,
    label: &str,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> Result<(), String> {
    let w = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .focused(false)
        .shadow(false)
        .transparent(true)
        .visible(false)
        .accept_first_mouse(true)
        .position(pos.x as f64, pos.y as f64)
        .inner_size(size.width as f64, size.height as f64)
        .build()
        .map_err(|e| format!("创建覆盖窗失败({label}): {e}"))?;
    if let Err(e) = disable_overlay_transitions(&w) {
        log::warn!("关闭覆盖窗动画失败({label}): {e}");
    }
    // Builder 使用逻辑坐标，多屏和高 DPI 下用物理像素校准。
    if let Err(e) = w.set_position(pos).and_then(|_| w.set_size(size)) {
        let _ = w.destroy();
        return Err(format!("定位覆盖窗失败({label}): {e}"));
    }
    Ok(())
}

/// 批注不启动截图会话。前端挂载完成后才显示窗口，热键可独立销毁它。
pub fn toggle_annotation(app: &AppHandle) -> Result<(), String> {
    const LABEL: &str = "annotation";
    static TOGGLE: Mutex<()> = Mutex::new(());
    let _guard = TOGGLE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(window) = app.get_webview_window(LABEL) {
        return window.destroy().map_err(|e| e.to_string());
    }
    let (x, y) = cursor_pos();
    let monitor = app.monitor_from_point(x.into(), y.into())
        .map_err(|e| e.to_string())?
        .ok_or("找不到光标所在的显示器")?;
    create_overlay(app, LABEL, *monitor.position(), *monitor.size())
}

/// 热键/托盘入口:启动截图会话。
/// 会话中再按:
///   - 覆盖窗可见 → 用户主动取消(系统级退路,不依赖前端)
///   - 覆盖窗不可见 → 状态卡死的残留会话,先复位再正常启动(自愈)
static DELAY: AtomicU64 = AtomicU64::new(0);

pub fn delay_capture(app: &AppHandle, seconds: u64) {
    if in_session() { return; }
    let app = app.clone();
    let id = REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    DELAY.store(id, Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
        if DELAY.compare_exchange(id, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok()
            && !in_session() && crate::screenshot_enabled(&app) {
            begin_capture(&app);
        }
    });
}

pub fn begin_capture(app: &AppHandle) {
    if DELAY.swap(0, Ordering::SeqCst) != 0 { return; }
    if scroll::finish_if_scrolling() {
        return;
    }
    if IN_SESSION.load(Ordering::SeqCst) {
        let visible = overlay_visible(app);
        end_session_internal(app);
        if visible {
            log::info!("再次触发截图，已取消当前截图会话");
            return;
        }
        // 残留状态(会话标志未复位但窗口已不可见):复位后继续启动新会话
        log::warn!("检测到残留截图会话状态,已复位并重新启动");
    }
    IN_SESSION.store(true, Ordering::SeqCst);
    let revision = REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    // LL 键盘钩子:屏蔽 Win 键 + 全局 Esc 逃生(不依赖键盘焦点,系统级退路)
    let cb_app = app.clone();
    win_block::start_block(move || {
        let app = cb_app.clone();
        std::thread::spawn(move || end_session_internal(&app));
    });
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(e) = run_capture(&app, revision) {
            log::error!("截图启动失败: {e}");
            if capture_is_current(revision) {
                end_session_internal(&app);
            }
        }
    });
}

/// 任一覆盖窗当前是否可见。
fn overlay_visible(app: &AppHandle) -> bool {
    app.webview_windows().into_iter().any(|(label, w)| {
        label.starts_with("overlay-") && w.is_visible().unwrap_or(false)
    })
}

/// 记录最后一次 emit 的载荷,供前端就绪后重取(首次创建窗口时 emit 会丢失)。
static LAST_PAYLOADS: Mutex<Vec<(u32, CaptureStartPayload)>> = Mutex::new(Vec::new());

fn capture_is_current(revision: u64) -> bool {
    in_session() && REVISION.load(Ordering::SeqCst) == revision
}

fn run_capture(app: &AppHandle, revision: u64) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let foreground = unsafe { GetForegroundWindow() };
    let frames = capture_frames(crate::capture_options(app).cursor, foreground)?;
    log::info!("[截图计时] 截屏: {:?} ({} 显示器)", t0.elapsed(), frames.len());
    if !capture_is_current(revision) {
        return Ok(());
    }
    // 覆盖窗显示之前冻结顶层边界，控件仍在停留时按需探测。
    let windows = window_probe::visible_windows();
    ensure_overlays(app, &frames)?;

    // 冻结帧 Fast PNG 编码(内存直出,免磁盘 IO)
    let t2 = std::time::Instant::now();
    let mut pngs = Vec::with_capacity(frames.len());
    let mut pending = Vec::new();
    for f in &frames {
        if !capture_is_current(revision) {
            return Ok(());
        }
        let png = Arc::new(encode_rgba_png(&f.rgba, f.width, f.height)?);
        pngs.push((f.monitor_id, png));
        pending.push(f.monitor_id);
    }
    log::info!("[截图计时] PNG 编码: {:?}", t2.elapsed());
    if !capture_is_current(revision) {
        return Ok(());
    }

    // 关键顺序:就绪集合与会话必须在 emit 之前建立。
    // 否则前端秒回 screenshot_overlay_ready 时会因集合尚未创建而丢信号,
    // 导致等满超时、本次截图被误杀(用户感知为"快捷键失效")。
    {
        let mut p = PENDING_READY.lock().unwrap_or_else(|p| p.into_inner());
        *p = Some(pending);
    }
    {
        let mut sess = SESSION.lock().unwrap_or_else(|p| p.into_inner());
        *sess = Some(CaptureSession { frames, pngs });
    }
    clear_last_payloads();

    // 逐显示器 emit 开始载荷
    for f in session_frames() {
        if !capture_is_current(revision) {
            return Ok(());
        }
        let payload = CaptureStartPayload {
            revision,
            monitor_id: f.monitor_id,
            frame_url: frame_url(f.monitor_id, revision),
            frame_width: f.width,
            frame_height: f.height,
            monitor_x: f.x,
            monitor_y: f.y,
            monitor_width: f.width,
            monitor_height: f.height,
            scale_factor: f.scale_factor,
            windows: windows.clone(),
        };
        LAST_PAYLOADS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push((f.monitor_id, payload.clone()));
        app.emit_to(
            &format!("overlay-{}", f.monitor_id),
            "screenshot:start",
            payload.clone(),
        )
        .map_err(|e| format!("emit screenshot:start 失败: {e}"))?;
    }

    // 唤醒被节流的 WebView2，所有屏幕绘制完成前保持文档焦点。
    for f in session_frames() {
        if !capture_is_current(revision) {
            return Ok(());
        }
        if let Some(w) = app.get_webview_window(&format!("overlay-{}", f.monitor_id)) {
            overlay::stage(&w, Some(&f))?;
        }
    }

    // 最后一块屏就绪后立即接管输入，冷启动仍保留 5s 超时。
    let ready = {
        let pending = PENDING_READY.lock().unwrap_or_else(|p| p.into_inner());
        let (pending, _) = READY_CHANGED
            .wait_timeout_while(pending, std::time::Duration::from_secs(5), |ids| {
                capture_is_current(revision) && ids.as_ref().is_some_and(|v| !v.is_empty())
            })
            .unwrap_or_else(|p| p.into_inner());
        pending.as_ref().is_some_and(Vec::is_empty)
    };
    if !capture_is_current(revision) {
        return Ok(());
    }
    if !ready {
        log::warn!("截图覆盖窗就绪超时(5s),取消本次会话并恢复输入");
        end_session_internal(app);
        return Ok(());
    }

    // 光标所在屏接收键盘操作。用户已点击其他覆盖窗时，不再抢回焦点。
    let frames = session_frames();
    let (cx, cy) = cursor_pos();
    let focus_id = monitor_for_point(&frames, cx, cy);
    for f in &frames {
        if !capture_is_current(revision) {
            return Ok(());
        }
        if let Some(w) = app.get_webview_window(&format!("overlay-{}", f.monitor_id)) {
            overlay::passthrough(&w, false)?;
        }
    }
    log::info!("[截图计时] 可交互: {:?}", t0.elapsed());
    if !capture_is_current(revision) {
        return Ok(());
    }
    if let Some(w) = app.get_webview_window(&format!("overlay-{focus_id}")) {
        overlay::focus_if_unchanged(&w, foreground);
    }
    log::info!("[截图计时] 总计(到显示): {:?}", t0.elapsed());
    app.emit("screenshot:revealed", revision).ok();
    Ok(())
}

/// 刷新当前屏幕，保留同一会话，其余显示器不闪烁。
#[tauri::command]
pub async fn screenshot_refresh(app: AppHandle, revision: u64, monitor_id: u32) -> Result<(String, Vec<WindowRectDto>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !capture_is_current(revision) { return Err("截图会话已结束".into()); }
        let mut frame = session_frames().into_iter().find(|f| f.monitor_id == monitor_id).ok_or("屏幕不可用")?;
        let window = app.get_webview_window(&format!("overlay-{monitor_id}")).ok_or("截图窗口不可用")?;
        let monitors = xcap::Monitor::all().map_err(|e| e.to_string())?;
        let monitor = monitors.iter().find(|m| m.x().ok() == Some(frame.x) && m.y().ok() == Some(frame.y))
            .ok_or("显示器布局已改变，请重新截图")?;
        let cursor = crate::capture_options(&app).cursor;
        overlay::hide(&window)?;
        let foreground = unsafe { GetForegroundWindow() };
        // 刷新时覆盖窗可能尚未交还焦点，此时保留原截图的来源。
        let mut pid = 0;
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(foreground, Some(&mut pid)) };
        if pid != 0 && pid != std::process::id() {
            frame.source_path = screenshot_source_path(foreground);
        }
        unsafe { let _ = windows::Win32::Graphics::Dwm::DwmFlush(); }
        let image = monitor.capture_image();
        let windows = window_probe::visible_windows();
        if !capture_is_current(revision) { return Err("截图会话已结束".into()); }
        overlay::restore(&window)?;
        overlay::focus_if_unchanged(&window, foreground);
        let mut image = image.map_err(|e| e.to_string())?;
        if image.dimensions() != (frame.width, frame.height) { return Err("分辨率已改变，请重新截图".into()); }
        force_opaque(&mut image);
        if cursor {
            if let Some((icon, x, y)) = crate::platform::app_icon::cursor_image() {
                image::imageops::overlay(&mut image, &icon, (x-frame.x) as i64, (y-frame.y) as i64);
            }
        }
        let png = Arc::new(encode_png(&image)?);
        frame.rgba = Arc::new(image.into_raw());
        let mut session = SESSION.lock().unwrap_or_else(|p| p.into_inner());
        let s = session.as_mut().filter(|_| capture_is_current(revision)).ok_or("截图会话已结束")?;
        *s.frames.iter_mut().find(|f| f.monitor_id == monitor_id).ok_or("屏幕不可用")? = frame;
        s.pngs.iter_mut().find(|(id, _)| *id == monitor_id).ok_or("屏幕不可用")?.1 = png;
        Ok((format!("{}&refresh={}", frame_url(monitor_id, revision), uuid::Uuid::new_v4()), windows))
    }).await.map_err(|e| e.to_string())?
}

/// 取当前会话帧快照。
fn session_frames() -> Vec<FrozenFrame> {
    SESSION
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(|s| s.frames.clone())
        .unwrap_or_default()
}

/// 供命令层取冻结帧(会话结束前调用)。
pub fn session_frames_public() -> Vec<FrozenFrame> {
    session_frames()
}

/// 贴图缓存路径:%LOCALAPPDATA%/NexClip/screenshot/pins/pin-<id>.png。
pub fn pin_path(pin_id: &str) -> std::path::PathBuf {
    let dir = screenshot_cache_dir_of().join("pins");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(format!("pin-{pin_id}.png"))
}

/// 纯文本贴图缓存路径。
pub fn pin_text_path(pin_id: &str) -> std::path::PathBuf {
    let dir = screenshot_cache_dir_of().join("pins");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(format!("pin-{pin_id}.txt"))
}

/// 贴图标注层路径(透明 PNG;与原图分离存储,支持反复编辑)。
pub fn pin_annotation_path(pin_id: &str) -> std::path::PathBuf {
    let dir = screenshot_cache_dir_of().join("pins");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(format!("pin-{pin_id}.ann.png"))
}

/// 贴图标注对象 JSON(恢复为可编辑对象)。
pub fn pin_annotation_json_path(pin_id: &str) -> std::path::PathBuf {
    let dir = screenshot_cache_dir_of().join("pins");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(format!("pin-{pin_id}.ann.json"))
}

/// 合成贴图输出:原图 + 标注层(标注层不存在则仅原图)。
pub fn pin_composited(pin_id: &str) -> Result<image::RgbaImage, String> {
    let base_png = std::fs::read(pin_path(pin_id)).map_err(|e| format!("读取贴图失败: {e}"))?;
    let mut base = image::load_from_memory(&base_png)
        .map_err(|e| format!("贴图解码失败: {e}"))?
        .into_rgba8();
    let ann_path = pin_annotation_path(pin_id);
    if ann_path.exists() {
        if let Ok(ann_bytes) = std::fs::read(&ann_path) {
            composite_annotation(&mut base, Some(&ann_bytes), 1.0)?;
        }
    }
    Ok(base)
}

fn screenshot_cache_dir_of() -> std::path::PathBuf {
    settings::resolve_storage_dir("").join("screenshot")
}

/// overlay 就绪回报(前端预加载冻结帧后调用)。
pub fn overlay_ready(revision: u64, monitor_id: u32) {
    let mut p = PENDING_READY.lock().unwrap_or_else(|p| p.into_inner());
    if !capture_is_current(revision) {
        return; // 旧会话事件,忽略
    }
    if let Some(v) = p.as_mut() {
        v.retain(|&id| id != monitor_id);
        if v.is_empty() {
            READY_CHANGED.notify_all();
        }
    }
}

/// 前端启动时拉取未消费的 screenshot:start 载荷(覆盖首次创建窗口错过 emit 的问题)。
pub fn pending_start_payload(monitor_id: u32) -> Option<CaptureStartPayload> {
    LAST_PAYLOADS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .find(|(id, _)| *id == monitor_id)
        .map(|(_, p)| p.clone())
}

fn clear_last_payloads() {
    LAST_PAYLOADS.lock().unwrap_or_else(|p| p.into_inner()).clear();
}

/// 取消截图会话:隐藏全部覆盖窗。
pub fn cancel(app: &AppHandle) {
    end_session_internal(app);
}

/// 结束会话(scroll.rs 也调用)。
pub fn end_session_internal(app: &AppHandle) {
    IN_SESSION.store(false, Ordering::SeqCst);
    win_block::stop_block();
    let rev = REVISION.load(Ordering::SeqCst);
    let scroll_monitor = scroll::cancel(rev);
    for (label, w) in app.webview_windows() {
        if label.starts_with("overlay-") {
            let _ = overlay::hide(&w);
            if scroll_monitor.is_some_and(|id| label == format!("overlay-{id}")) {
                let _ = w.set_content_protected(false);
            }
        }
    }
    app.emit("screenshot:end", rev).ok();
    *SESSION.lock().unwrap_or_else(|p| p.into_inner()) = None;
    *PENDING_READY.lock().unwrap_or_else(|p| p.into_inner()) = None;
    READY_CHANGED.notify_all();
    clear_last_payloads();
}

fn monitor_for_point(frames: &[FrozenFrame], x: i32, y: i32) -> u32 {
    for f in frames {
        if x >= f.x && x < f.x + f.width as i32 && y >= f.y && y < f.y + f.height as i32 {
            return f.monitor_id;
        }
    }
    frames.first().map_or(0, |f| f.monitor_id)
}

// ==================== 快捷截图(无选区 UI) ====================

/// 光标所在点(虚拟桌面物理坐标)。
fn cursor_pos() -> (i32, i32) {
    unsafe {
        let mut p = windows::Win32::Foundation::POINT::default();
        let _ = windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut p);
        (p.x, p.y)
    }
}

/// 前台窗口物理矩形(DWM 扩展边界优先)。
fn foreground_window_rect(hwnd: HWND) -> Option<RectI> {
    let _dpi = window_probe::PhysicalPixels::enter();
    unsafe {
        if hwnd.is_invalid() {
            return None;
        }
        let rect = window_probe::frame_bounds(hwnd)?;
        Some(RectI {
            x: rect.left,
            y: rect.top,
            w: (rect.right - rect.left).max(0) as u32,
            h: (rect.bottom - rect.top).max(0) as u32,
        })
    }
}

pub struct RectI {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// 活屏截取:截光标所在显示器全屏 → 复制 → 闪烁反馈。
pub fn quick_capture_screen(app: &AppHandle) {
    if in_session() {
        return;
    }
    let source_path = screenshot_source_path(unsafe { GetForegroundWindow() });
    let (cx, cy) = cursor_pos();
    let monitors = match xcap::Monitor::all() {
        Ok(v) => v,
        Err(e) => return log::error!("快捷截屏枚举显示器失败: {e}"),
    };
    let m = match monitors.iter().find(|m| {
        let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
        let (mw, mh) = (m.width().unwrap_or(0), m.height().unwrap_or(0));
        cx >= mx && cx < mx + mw as i32 && cy >= my && cy < my + mh as i32
    }) {
        Some(m) => m,
        None => return log::error!("未找到光标所在显示器"),
    };
    let mut img = match m.capture_image() {
        Ok(mut i) => { force_opaque(&mut i); i }
        Err(e) => return log::error!("快捷截屏失败: {e}"),
    };
    let options = crate::capture_options(app);
    if options.cursor {
        if let Some((icon, x, y)) = crate::platform::app_icon::cursor_image() {
            image::imageops::overlay(&mut img, &icon, (x - m.x().unwrap_or(0)) as i64, (y - m.y().unwrap_or(0)) as i64);
        }
    }
    let mid = monitor_at(cx, cy);
    if let Err(e) = copy_image(img, source_path, options.output_max_edge) {
        return log::error!("快捷截屏复制失败: {e}");
    }
    flash_overlay(app, mid, None);
}

/// 活动窗口截取:前台窗口矩形 → 所在显示器截屏 → 裁剪 → 复制 → 闪烁反馈。
pub fn quick_capture_window(app: &AppHandle) {
    if in_session() {
        return;
    }
    let foreground = unsafe { GetForegroundWindow() };
    let Some(rect) = foreground_window_rect(foreground) else {
        return log::error!("快捷截窗:未获取前台窗口");
    };
    let source_path = screenshot_source_path(foreground);
    let (cx, cy) = (rect.x + rect.w as i32 / 2, rect.y + rect.h as i32 / 2);
    let monitors = match xcap::Monitor::all() {
        Ok(v) => v,
        Err(e) => return log::error!("快捷截窗枚举显示器失败: {e}"),
    };
    let m = match monitors.iter().find(|m| {
        let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
        let (mw, mh) = (m.width().unwrap_or(0), m.height().unwrap_or(0));
        cx >= mx && cx < mx + mw as i32 && cy >= my && cy < my + mh as i32
    }) {
        Some(m) => m,
        None => return log::error!("快捷截窗:窗口不在任何显示器上"),
    };
    let img = match m.capture_image() {
        Ok(mut i) => { force_opaque(&mut i); i }
        Err(e) => return log::error!("快捷截窗失败: {e}"),
    };
    let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
    let (mw, mh) = (img.width(), img.height());
    // 窗口矩形 → 显示器本地物理坐标,clamp
    let x0 = (rect.x - mx).clamp(0, mw.saturating_sub(1) as i32) as u32;
    let y0 = (rect.y - my).clamp(0, mh.saturating_sub(1) as i32) as u32;
    let x1 = (rect.x + rect.w as i32 - mx).clamp(0, mw as i32) as u32;
    let y1 = (rect.y + rect.h as i32 - my).clamp(0, mh as i32) as u32;
    let (w, h) = (x1.saturating_sub(x0), y1.saturating_sub(y0));
    if w == 0 || h == 0 {
        return log::error!("快捷截窗:窗口区域无效");
    }
    let mut cropped = image::RgbaImage::new(w, h);
    for row in 0..h {
        let src_start = ((y0 + row) as usize * mw as usize + x0 as usize) * 4;
        let src_end = src_start + w as usize * 4;
        let dst_start = row as usize * w as usize * 4;
        cropped.as_mut()[dst_start..dst_start + w as usize * 4]
            .copy_from_slice(&img.as_raw()[src_start..src_end]);
    }
    let options = crate::capture_options(app);
    if options.cursor {
        if let Some((icon, x, y)) = crate::platform::app_icon::cursor_image() {
            image::imageops::overlay(&mut cropped, &icon, (x - mx - x0 as i32) as i64, (y - my - y0 as i32) as i64);
        }
    }
    if let Err(e) = copy_image(cropped, source_path, options.output_max_edge) {
        return log::error!("快捷截窗复制失败: {e}");
    }
    let mid = monitor_at(cx, cy);
    let local = (x0 as i32, y0 as i32, w, h);
    flash_overlay(app, mid, Some(local));
}

fn monitor_at(x: i32, y: i32) -> u32 {
    let monitors = xcap::Monitor::all().unwrap_or_default();
    for (idx, m) in monitors.iter().enumerate() {
        let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
        let (mw, mh) = (m.width().unwrap_or(0), m.height().unwrap_or(0));
        if x >= mx && x < mx + mw as i32 && y >= my && y < my + mh as i32 {
            return idx as u32;
        }
    }
    0
}

/// 闪烁反馈:覆盖窗显示蓝色边框 420ms(不进会话,快速截图专用)。
fn flash_overlay(app: &AppHandle, monitor_id: u32, rect: Option<(i32, i32, u32, u32)>) {
    if in_session() {
        return;
    }
    let label = format!("overlay-{monitor_id}");
    // 无覆盖窗时先确保存在(快捷截图也可能在会话外)
    let ok = if app.get_webview_window(&label).is_some() {
        true
    } else {
        ensure_overlays(app, &[monitor_frame(monitor_id)]).is_ok()
    };
    if !ok {
        return;
    }
    let scale = monitor_frame_scale(monitor_id);
    let payload = FlashPayload { monitor_id, rect, duration_ms: 420, scale_factor: scale };
    let _ = app.emit_to(&label, "screenshot:flash", payload);
    if let Some(w) = app.get_webview_window(&label) {
        if let Err(e) = overlay::stage(&w, None) {
            log::warn!("无法显示截图反馈: {e}");
            return;
        }
        let app2 = app.clone();
        let label2 = label.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(520));
            if !in_session() {
                if let Some(w) = app2.get_webview_window(&label2) {
                    let _ = overlay::hide(&w);
                }
            }
        });
    }
}

/// 单显示器帧(快捷截屏用,不进会话)。
fn monitor_frame(monitor_id: u32) -> FrozenFrame {
    let monitors = xcap::Monitor::all().unwrap_or_default();
    let m = monitors.get(monitor_id as usize);
    if let Some(m) = m {
        if let Ok(img) = m.capture_image() {
            return FrozenFrame {
                monitor_id,
                source_path: None,
                rgba: Arc::default(),
                width: img.width(),
                height: img.height(),
                scale_factor: m.scale_factor().unwrap_or(1.0) as f64,
                x: m.x().unwrap_or(0),
                y: m.y().unwrap_or(0),
            };
        }
    }
    FrozenFrame {
        monitor_id,
        source_path: None,
        rgba: Arc::default(),
        width: 1920,
        height: 1080,
        scale_factor: 1.0,
        x: 0,
        y: 0,
    }
}

/// 单显示器 DPI 缩放。
fn monitor_frame_scale(monitor_id: u32) -> f64 {
    let monitors = xcap::Monitor::all().unwrap_or_default();
    monitors
        .get(monitor_id as usize)
        .and_then(|m| m.scale_factor().ok())
        .map(|s| s as f64)
        .unwrap_or(1.0)
}

/// 逻辑选区(显示器本地 CSS 像素) → 物理像素矩形(已 clamp 到帧边界)。
pub fn physical_crop_rect(
    frame: &FrozenFrame,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> (u32, u32, u32, u32) {
    let sx = (x * frame.scale_factor).round().max(0.0) as i64;
    let sy = (y * frame.scale_factor).round().max(0.0) as i64;
    let sw = (width * frame.scale_factor).round() as i64;
    let sh = (height * frame.scale_factor).round() as i64;
    let fw = frame.width as i64;
    let fh = frame.height as i64;
    let x0 = sx.clamp(0, fw.saturating_sub(1));
    let y0 = sy.clamp(0, fh.saturating_sub(1));
    let x1 = (sx + sw).clamp(0, fw);
    let y1 = (sy + sh).clamp(0, fh);
    (
        x0 as u32,
        y0 as u32,
        (x1 - x0).max(0) as u32,
        (y1 - y0).max(0) as u32,
    )
}

/// 行级 RGBA 裁剪拷贝。
pub fn crop_rgba(frame: &FrozenFrame, rect: (u32, u32, u32, u32)) -> Option<image::RgbaImage> {
    let (x, y, w, h) = rect;
    if w == 0 || h == 0 {
        return None;
    }
    let mut out = image::RgbaImage::new(w, h);
    for row in 0..h {
        let src_start = ((y + row) as usize * frame.width as usize + x as usize) * 4;
        let src_end = src_start + w as usize * 4;
        let dst_start = row as usize * w as usize * 4;
        out.as_mut()[dst_start..dst_start + w as usize * 4]
            .copy_from_slice(&frame.rgba[src_start..src_end]);
    }
    Some(out)
}

/// 合成标注层(透明 PNG 字节,选区相对坐标,物理像素)到裁剪结果上。
pub fn composite_annotation(
    base: &mut image::RgbaImage,
    annotation_png: Option<&[u8]>,
    scale_factor: f64,
) -> Result<(), String> {
    let Some(png) = annotation_png else { return Ok(()) };
    if png.is_empty() {
        return Ok(());
    }
    let ann_img = image::load_from_memory(png).map_err(|e| format!("标注层解码失败: {e}"))?;
    // 标注层为物理像素(前端在选区 canvas 上按 scale_factor 绘制),尺寸不符时缩放对齐
    let (bw, bh) = (base.width(), base.height());
    let ann_rgba = if ann_img.width() != bw || ann_img.height() != bh {
        ann_img.resize_exact(bw, bh, image::imageops::FilterType::Triangle).into_rgba8()
    } else {
        ann_img.into_rgba8()
    };
    let _ = scale_factor;
    image::imageops::overlay(base, &ann_rgba, 0, 0);
    Ok(())
}

/// 图像调整参数(与 flashot 对齐;-100..100,0=不变)。
#[derive(serde::Deserialize, Clone, Copy, Default)]
#[serde(rename_all = "camelCase")]
pub struct Adjustments {
    pub grayscale: bool,
    pub brightness: f32,
    pub contrast: f32,
    pub saturation: f32,
}

/// 应用图像调整(灰度 → 亮度 → 对比度 → 饱和度)。
pub fn apply_adjustments(img: &mut image::RgbaImage, adj: &Adjustments) {
    // 灰度
    if adj.grayscale {
        for p in img.pixels_mut() {
            let l = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
            p[0] = l.clamp(0.0, 255.0) as u8;
            p[1] = l.clamp(0.0, 255.0) as u8;
            p[2] = l.clamp(0.0, 255.0) as u8;
        }
    }
    // 亮度:通道加偏移
    let b = adj.brightness * 2.55;
    if b.abs() > 0.01 {
        for p in img.pixels_mut() {
            p[0] = ((p[0] as f32 + b).round() as i32).clamp(0, 255) as u8;
            p[1] = ((p[1] as f32 + b).round() as i32).clamp(0, 255) as u8;
            p[2] = ((p[2] as f32 + b).round() as i32).clamp(0, 255) as u8;
        }
    }
    // 对比度:围绕 128 缩放
    let c = 1.0 + adj.contrast / 100.0;
    if (c - 1.0).abs() > 0.01 {
        for p in img.pixels_mut() {
            p[0] = (((p[0] as f32 - 128.0) * c + 128.0).round() as i32).clamp(0, 255) as u8;
            p[1] = (((p[1] as f32 - 128.0) * c + 128.0).round() as i32).clamp(0, 255) as u8;
            p[2] = (((p[2] as f32 - 128.0) * c + 128.0).round() as i32).clamp(0, 255) as u8;
        }
    }
    // 饱和度:与亮度按比例混合(s=0 → 灰)
    let s = 1.0 + adj.saturation / 100.0;
    if (s - 1.0).abs() > 0.01 {
        for p in img.pixels_mut() {
            let l = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
            p[0] = ((l + (p[0] as f32 - l) * s).round() as i32).clamp(0, 255) as u8;
            p[1] = ((l + (p[1] as f32 - l) * s).round() as i32).clamp(0, 255) as u8;
            p[2] = ((l + (p[2] as f32 - l) * s).round() as i32).clamp(0, 255) as u8;
        }
    }
}

/// 圆角:四角 alpha 渐变裁切(抗锯齿,1px 边缘羽化)。
pub fn apply_corner_radius(img: &mut image::RgbaImage, radius: u32) {
    if radius == 0 {
        return;
    }
    let (w, h) = (img.width(), img.height());
    let r = radius.min(w / 2).min(h / 2);
    if r == 0 {
        return;
    }
    for y in (0..r).chain(h - r..h) {
        for x in (0..r).chain(w - r..w) {
            // 角内圆心
            let (cx, cy) = if x < r && y < r {
                (r, r)
            } else if x >= w - r && y < r {
                (w - r, r)
            } else if x < r && y >= h - r {
                (r, h - r)
            } else {
                (w - r, h - r)
            };
            let dx = (x as f32 + 0.5 - cx as f32).abs();
            let dy = (y as f32 + 0.5 - cy as f32).abs();
            let dist = (dx * dx + dy * dy).sqrt();
            let p = img.get_pixel_mut(x, y);
            if dist > r as f32 + 0.5 {
                p.0[3] = 0;
            } else if dist > r as f32 - 0.5 {
                // 边缘羽化
                let t = (r as f32 + 0.5 - dist).clamp(0.0, 1.0);
                p.0[3] = (p.0[3] as f32 * t) as u8;
            }
        }
    }
}

/// Generate both clipboard formats from the same pixels before opening the clipboard.
pub(crate) fn clipboard_payload(
    rgba: &[u8], width: u32, height: u32, source_path: Option<String>,
) -> Result<crate::platform::writer::WritePayload, String> {
    use crate::platform::writer::{rgba_to_dib, WritePayload};
    let (png, dib) = if rgba.len() >= 1024 * 1024 {
        std::thread::scope(|scope| -> Result<_, String> {
            let bitmap = std::thread::Builder::new().name("screenshot-dib".into())
                .spawn_scoped(scope, || rgba_to_dib(rgba, width, height))
                .map_err(|e| e.to_string())?;
            let png = encode_rgba_png(rgba, width, height)?;
            Ok((png, bitmap.join().map_err(|_| "位图生成失败")??))
        })?
    } else {
        (encode_rgba_png(rgba, width, height)?, rgba_to_dib(rgba, width, height)?)
    };
    Ok(WritePayload::Screenshot { png, dib: Some(dib), source_path })
}

fn output_dimensions(w: u32, h: u32, limit: u32, scrolling: bool) -> (u32, u32) {
    let edge = if scrolling { w } else { w.max(h) };
    if limit == 0 || edge <= limit {
        return (w, h);
    }
    let scale = |n: u32| {
        let rounded = (u64::from(n) * u64::from(limit) + u64::from(edge / 2)) / u64::from(edge);
        rounded.max(1) as u32
    };
    (scale(w), scale(h))
}

// DynamicImage dispatches into the optimized image crate even in debug builds.
fn resize_output(img: &image::DynamicImage, w: u32, h: u32) -> image::RgbaImage {
    // thumbnail_exact sums each block in u32. Very small custom sizes can overflow it.
    let block = u64::from(img.width() / w) * u64::from(img.height() / h);
    if img.width().is_multiple_of(w) && img.height().is_multiple_of(h)
        && block <= u64::from(u32::MAX / 256)
    {
        img.thumbnail_exact(w, h).into_rgba8()
    } else {
        img.resize_exact(w, h, image::imageops::FilterType::Triangle).into_rgba8()
    }
}

pub(crate) fn output_image(img: image::RgbaImage, limit: u32) -> image::RgbaImage {
    let (w, h) = output_dimensions(img.width(), img.height(), limit, false);
    if img.dimensions() == (w, h) {
        return img;
    }
    resize_output(&image::DynamicImage::ImageRgba8(img), w, h)
}

pub(crate) fn copy_image(img: image::RgbaImage, source_path: Option<String>, limit: u32) -> Result<(), String> {
    let img = output_image(img, limit);
    let payload = clipboard_payload(&img, img.width(), img.height(), source_path)?;
    drop(img);
    crate::platform::writer::submit(payload, 5000)
}

pub(crate) fn unedited_full_frame(
    monitor_id: u32, x: f64, y: f64, width: f64, height: f64, limit: u32,
) -> Option<(FrozenFrame, Arc<Vec<u8>>)> {
    let session = SESSION.lock().unwrap_or_else(|p| p.into_inner());
    let session = session.as_ref()?;
    let frame = session.frames.iter().find(|f| f.monitor_id == monitor_id)?;
    if (limit > 0 && frame.width.max(frame.height) > limit)
        || physical_crop_rect(frame, x, y, width, height) != (0, 0, frame.width, frame.height) {
        return None;
    }
    let (_, png) = session.pngs.iter().find(|(id, _)| *id == monitor_id)?;
    Some((frame.clone(), png.clone()))
}

/// 保存/贴图共用的编码 PNG(Fast 压缩,4K 提速一个数量级)。
pub fn encode_png(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    encode_rgba_png(img.as_raw(), img.width(), img.height())
}

fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::ImageEncoder;
    let mut buf = Vec::new();
    let enc = PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, FilterType::Sub);
    enc.write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(buf)
}

// ==================== 自定义协议帧供给与启动预创建 ====================

/// 同一显示器的每次截图使用独立 URL，防止复用上次预览的已解码图片。
fn frame_url(monitor_id: u32, revision: u64) -> String {
    format!("http://nexclip-frame.localhost/{monitor_id}?revision={revision}")
}

/// 贴图 URL。
pub fn pin_url(pin_id: &str) -> String {
    format!("http://nexclip-frame.localhost/p/{pin_id}")
}

/// 自定义协议处理器入口:路径 "/{monitor_id}" → 会话冻结帧;"/p/{pin_id}" → 贴图合成图。
pub fn serve_frame_request(path: &str) -> Result<Vec<u8>, String> {
    let path = path.replace("%2F", "/");
    let path = path.trim_start_matches('/');
    if let Some(pin_id) = path.strip_prefix("p/") {
        // 贴图输出 = 原图 + 标注层合成
        let img = pin_composited(pin_id)?;
        return encode_png(&img);
    }
    let id: u32 = path
        .split('/')
        .next()
        .unwrap_or("")
        .parse()
        .map_err(|_| "无效帧编号".to_string())?;
    let sess = SESSION.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(s) = sess.as_ref() {
        if let Some((_, png)) = s.pngs.iter().find(|(mid, _)| *mid == id) {
            return Ok(png.as_ref().clone());
        }
    }
    Err("会话不存在或帧已过期".into())
}

/// 应用启动时预创建覆盖窗(消除首次触发的 webview 冷启动延迟)。
pub fn preload_overlays(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        match monitor_geometries() {
            Ok(frames) => {
                if let Err(e) = ensure_overlays(&app, &frames) {
                    log::warn!("覆盖窗预创建失败: {e}");
                } else {
                    log::info!("截图覆盖窗预创建完成({} 个显示器)", frames.len());
                }
            }
            Err(e) => log::warn!("覆盖窗预创建跳过: {e}"),
        }
    });
}

/// 仅显示器几何信息(不截屏)。
fn monitor_geometries() -> Result<Vec<FrozenFrame>, String> {
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    Ok(monitors
        .iter()
        .enumerate()
        .map(|(idx, m)| FrozenFrame {
            monitor_id: idx as u32,
            source_path: None,
            rgba: Arc::default(),
            width: m.width().unwrap_or(1920) as u32,
            height: m.height().unwrap_or(1080) as u32,
            scale_factor: m.scale_factor().unwrap_or(1.0) as f64,
            x: m.x().unwrap_or(0),
            y: m.y().unwrap_or(0),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(monitor_id: u32, x: i32, scale_factor: f64) -> FrozenFrame {
        FrozenFrame {
            monitor_id,
            source_path: Some(r"C:\Apps\Editor.exe".into()),
            rgba: Arc::new((0..32).collect()),
            width: 4,
            height: 2,
            scale_factor,
            x,
            y: 0,
        }
    }

    #[test]
    fn opaque_frame_preserves_rgb_and_overwrites_every_alpha() {
        let mut img = image::RgbaImage::from_raw(2, 1, vec![1, 2, 3, 0, 4, 5, 6, 127]).unwrap();
        force_opaque(&mut img);
        assert_eq!(img.as_raw(), &[1, 2, 3, 255, 4, 5, 6, 255]);
    }

    #[test]
    fn preview_url_identifies_both_screen_and_session() {
        assert_ne!(frame_url(0, 1), frame_url(0, 2));
        assert_ne!(frame_url(0, 2), frame_url(1, 2));
    }

    #[test]
    fn monitor_hit_test_uses_physical_coordinates_and_exclusive_edges() {
        let screens = [frame(0, 0, 1.0), frame(1, -4, 1.5)];
        assert_eq!(monitor_for_point(&screens, -4, 0), 1);
        assert_eq!(monitor_for_point(&screens, -1, 1), 1);
        assert_eq!(monitor_for_point(&screens, 0, 1), 0);
        assert_eq!(monitor_for_point(&screens, -1, 2), 0);
    }

    #[test]
    fn output_preserves_aspect_ratio_without_upscaling() {
        assert_eq!(output_dimensions(3840, 2160, 0, false), (3840, 2160));
        assert_eq!(output_dimensions(3840, 2160, 1920, false), (1920, 1080));
        assert_eq!(output_dimensions(2160, 3840, 1920, false), (1080, 1920));
        assert_eq!(output_dimensions(1000, 777, 500, false), (500, 389));
        assert_eq!(output_dimensions(1, 10000, 512, false), (1, 512));
        assert_eq!(output_dimensions(800, 12000, 1280, true), (800, 12000));
        assert_eq!(output_dimensions(2400, 16000, 1200, true), (1200, 8000));
        let img = image::RgbaImage::from_pixel(200, 120, image::Rgba([20, 80, 50, 255]));
        let ptr = img.as_ptr();
        let original = output_image(img, 1920);
        assert_eq!(ptr, original.as_ptr());
        let reduced = output_image(original, 100);
        assert_eq!(reduced.dimensions(), (100, 60));
        assert_eq!(reduced.get_pixel(50, 30).0, [20, 80, 50, 255]);
        let custom = output_image(reduced, 73);
        assert_eq!(custom.dimensions(), (73, 44));
        assert_eq!(custom.get_pixel(12, 7).0, [20, 80, 50, 255]);
    }

    #[test]
    fn rounded_screenshot_keeps_center_and_symmetric_edges() {
        let mut img = image::RgbaImage::from_pixel(103, 51, image::Rgba([1, 2, 3, 200]));
        apply_corner_radius(&mut img, 10);
        for (x, y) in [(0, 0), (102, 0), (0, 50), (102, 50)] {
            assert_eq!(img.get_pixel(x, y)[3], 0);
        }
        assert_eq!(img.get_pixel(50, 0)[3], 200);
        assert_eq!(img.get_pixel(0, 25)[3], 200);
        assert_eq!(img.get_pixel(52, 33)[3], 200);
        assert!((1..200).contains(&img.get_pixel(6, 0)[3]));
    }

    #[test]
    fn frame_snapshots_share_pixels_and_preserve_crop_and_png() {
        let original = frame(1, -4, 1.5);
        let snapshot = original.clone();
        assert_eq!(snapshot.source_path.as_deref(), Some(r"C:\Apps\Editor.exe"));
        assert!(Arc::ptr_eq(&original.rgba, &snapshot.rgba));
        let rect = physical_crop_rect(&snapshot, 1.0, 0.0, 1.0, 1.0);
        let crop = crop_rgba(&snapshot, rect).unwrap();
        assert_eq!(crop.dimensions(), (2, 2));
        assert_eq!(crop.as_raw(), &[&original.rgba[8..16], &original.rgba[24..32]].concat());
        let png = encode_rgba_png(&snapshot.rgba, snapshot.width, snapshot.height).unwrap();
        let decoded = image::load_from_memory(&png).unwrap().into_rgba8();
        assert_eq!(decoded.as_raw(), original.rgba.as_ref());
    }
}
