pub mod capture;
pub mod clipboard;
pub mod clipboard_tools;
pub mod commands;
pub mod history;
pub mod ocr_engines;
pub mod ocr_ort;
pub mod formula_ort;
pub mod platform;
pub mod privacy;
pub mod screenshot;
pub mod settings;
pub mod smart;
pub mod sync;
pub mod update;
pub mod ui_lifecycle;

pub const VERSION: &str = env!("NEXCLIP_VERSION");

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition};

/// 应用级共享状态:历史库 + 设置。命令层整锁访问(数据量小,锁竞争可忽略)。
pub struct AppState {
    pub settings: settings::Settings,
    pub history: history::HistoryStore,
    /// 同步引擎实时状态(not_configured/connecting/connected/reconnecting/disconnected/offline)
    pub sync_status: Mutex<String>,
}

/// 置顶状态(前端图钉 / Ctrl+Alt+T 共用)。
static PINNED: AtomicBool = AtomicBool::new(false);

/// 粘贴目标:热键呼出弹窗瞬间记录的前台窗口(粘贴回注的注入目标)。
pub static PASTE_TARGET: Mutex<Option<platform::paste::PasteTarget>> = Mutex::new(None);

/// 当前显示中的直达卡片主操作(卡片隐藏时清空)。
/// 供「打开复制的链接」热键优先执行卡片动作(与旧版 OpenCopiedUrl 语义一致)。
static LAST_SMART_ACTION: Mutex<Option<(u64, smart::SmartActionSpec)>> = Mutex::new(None);
static TOAST_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ToastPayload {
    toast_revision: u64,
    #[serde(flatten)]
    action: smart::SmartAction,
}

fn pinned() -> bool {
    PINNED.load(Ordering::SeqCst)
}

pub fn set_pinned(pinned: bool, app: &AppHandle) {
    PINNED.store(pinned, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_always_on_top(pinned);
    }
    let _ = app.emit("pinned-changed", pinned);
}

/// 位置计算统一使用光标所在显示器的物理像素。
fn size_on_cursor_monitor(window: &tauri::WebviewWindow, x: i32, y: i32) -> (tauri::PhysicalSize<u32>, f64) {
    let size = window.outer_size().unwrap_or_default();
    let scale = window.scale_factor().unwrap_or(1.0);
    if let Ok(Some(monitor)) = window.monitor_from_point(x.into(), y.into()) {
        let target = monitor.scale_factor();
        return (size.to_logical::<f64>(scale).to_physical(target), target);
    }
    (size, scale)
}

fn popup_position(
    wa: &windows::Win32::Foundation::RECT,
    pt: windows::Win32::Foundation::POINT,
    size: tauri::PhysicalSize<u32>,
    center: bool,
    anchor_y: Option<i32>,
) -> PhysicalPosition<i32> {
    let (width, height) = (size.width as i32, size.height as i32);
    let (x, y) = if center {
        ((wa.left + wa.right) / 2 - width / 2, (wa.top + wa.bottom) / 2 - height / 2)
    } else {
        // 互传页没有历史卡片，继续以鼠标为窗口中心。
        let offset = anchor_y.filter(|&y| y > 0 && y < height).unwrap_or(height / 2);
        (pt.x - width / 2, pt.y - offset)
    };
    PhysicalPosition::new(
        x.clamp(wa.left, (wa.right - width).max(wa.left)),
        y.clamp(wa.top, (wa.bottom - height).max(wa.top)),
    )
}

#[cfg(test)]
mod popup_position_tests {
    use super::popup_position;
    use tauri::{PhysicalPosition, PhysicalSize};
    use windows::Win32::Foundation::{POINT, RECT};

    #[test]
    fn cursor_aligns_with_first_entry_independent_of_popup_height() {
        let wa = RECT { left: 0, top: 0, right: 2560, bottom: 1380 };
        let pt = POINT { x: 1010, y: 490 };
        for height in [550, 710, 965] {
            let size = PhysicalSize::new(591, height);
            let pos = popup_position(&wa, pt, size, false, Some(146));
            assert_eq!(pos, PhysicalPosition::new(715, 344));
        }
        let size = PhysicalSize::new(600, 700);
        assert_eq!(popup_position(&wa, pt, size, true, Some(146)), PhysicalPosition::new(980, 340));
        assert_eq!(popup_position(&wa, pt, size, false, None), PhysicalPosition::new(710, 140));
    }

    #[test]
    fn cursor_anchor_respects_work_area_on_secondary_monitor() {
        let wa = RECT { left: -1920, top: -100, right: 0, bottom: 940 };
        let position = |x, y| popup_position(&wa, POINT { x, y }, PhysicalSize::new(500, 700), false, Some(116));
        assert_eq!(position(-1919, -99), PhysicalPosition::new(-1920, -100));
        assert_eq!(position(-10, 939), PhysicalPosition::new(-500, 240));
        assert_eq!(position(-900, 350), PhysicalPosition::new(-1150, 234));
    }
}

fn position_main_at_cursor(window: &tauri::WebviewWindow, first_entry_y: Option<f64>) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut pt).is_err() { return; }
        let center = {
            let state = window.state::<Arc<Mutex<AppState>>>();
            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
            guard.settings.window_position_mode == "center"
        };
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let (size, target_scale) = size_on_cursor_monitor(window, pt.x, pt.y);
            let anchor = first_entry_y.filter(|_| !center).map(|y| {
                // 前端坐标从客户区开始，窗口定位从系统外框开始。
                let inset = match (window.inner_position(), window.outer_position(), window.scale_factor()) {
                    (Ok(inner), Ok(outer), Ok(scale)) => (inner.y - outer.y) as f64 / scale,
                    _ => 0.0,
                };
                ((y + inset) * target_scale).round() as i32
            });
            let _ = window.set_position(popup_position(&info.rcWork, pt, size, center, anchor));
        }
    }
}

fn show_main_at_cursor(app: &AppHandle) {
    ui_lifecycle::show(app);
}

pub fn hide_main(app: &AppHandle) {
    ui_lifecycle::hide(app);
}

fn save_main_size(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_minimized().unwrap_or(true) || w.is_maximized().unwrap_or(true) {
            return;
        }
        // 与 WebviewWindowBuilder::inner_size 对称，避免每次重建都叠加系统阴影边框。
        if let (Ok(size), Ok(scale)) = (w.inner_size(), w.scale_factor()) {
            if size.width == 0 || size.height == 0 { return; }
            let size = size.to_logical::<f64>(scale);
            let state = app.state::<Arc<Mutex<AppState>>>();
            let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
            let width = size.width;
            let height = size.height;
            if !guard.settings.window_size_is_inner
                || (guard.settings.window_width - width).abs() > 0.5
                || (guard.settings.window_height - height).abs() > 0.5
            {
                guard.settings.window_width = width;
                guard.settings.window_height = height;
                guard.settings.window_size_is_inner = true;
                settings::save_settings(&guard.settings);
            }
        }
    }
}

/// 智能直达 toast:检测 → 推送内容到 toast 窗口 → 右下角显示(不抢焦点)。
pub fn show_smart_toast(app: &AppHandle, state: &Arc<Mutex<AppState>>, text: &str) {
    let (copy_direct, toggles) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        let s = &guard.settings;
        let t = crate::smart::SmartToggles {
            color: s.smart_color_enabled,
            path: s.smart_path_enabled,
            deep_link: s.smart_deep_link_enabled,
            netdisk: s.smart_netdisk_enabled,
            url: s.smart_url_enabled,
        };
        (s.copy_direct_enabled, t)
    };
    if !copy_direct {
        return;
    }
    let Some(action) = crate::smart::detect(text, toggles, true) else {
        return;
    };
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || show_toast_window(&handle, action));
}

fn show_toast_window(app: &AppHandle, action: smart::SmartAction) {
    let Some(w) = app.get_webview_window("toast") else {
        return;
    };
    // 光标所在显示器工作区右下角(多显示器跟随光标)
    unsafe {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
            MONITOR_DEFAULTTOPRIMARY,
        };
        use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut cursor = POINT { x: 0, y: 0 };
        let hmon = if GetCursorPos(&mut cursor).is_ok() {
            MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST)
        } else {
            MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY)
        };
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut info).as_bool() {
            let (size, _) = size_on_cursor_monitor(&w, cursor.x, cursor.y);
            let wa = &info.rcWork;
            let x = wa.right - size.width as i32 - 12;
            let y = wa.bottom - size.height as i32 - 12;
            let _ = w.set_position(PhysicalPosition::new(x, y));
        }
    }
    let revision = TOAST_REVISION.fetch_add(1, Ordering::Relaxed) + 1;
    *LAST_SMART_ACTION.lock().unwrap_or_else(|p| p.into_inner()) = Some((revision, action.primary.clone()));
    let _ = app.emit_to("toast", "smart-action", ToastPayload { toast_revision: revision, action });
    let _ = w.show();
}

pub fn toggle_main(app: &AppHandle) {
    if ui_lifecycle::main_ui_state(app.clone()).visible {
        hide_main(app);
    } else {
        let target = platform::paste::capture_target();
        *PASTE_TARGET.lock().unwrap_or_else(|p| p.into_inner()) = target;
        show_main_at_cursor(app);
    }
}

/// 系统通知(受设置 notifyEnabled 控制):同步事件与错误。
/// Windows 上走 tauri-plugin-notification(Toast 通知,不抢焦点)。
pub fn notify(app: &AppHandle, state: &Arc<Mutex<AppState>>, title: &str, body: &str) {
    let enabled = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.settings.notify_enabled
    };
    if !enabled {
        return;
    }
    use tauri_plugin_notification::NotificationExt;
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

/// 显示设置窗口:按当前主题设置原生标题栏颜色(深色模式不再白条)。
/// 托盘菜单 / Alt+X 热键 / 弹窗齿轮三条路径统一走这里。
pub(crate) fn show_settings_window(app: &AppHandle) {
    use tauri::Theme;
    let dark = {
        let state = app.state::<Arc<Mutex<AppState>>>();
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        match guard.settings.theme_mode.as_str() {
            "dark" => true,
            "light" => false,
            _ => sys_dark_mode(),
        }
    };
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.set_theme(if dark { Some(Theme::Dark) } else { Some(Theme::Light) });
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 读系统"应用深色模式"(HKCU\...\Themes\Personalize\AppsUseLightTheme)。
fn sys_dark_mode() -> bool {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        REG_NONE,
    };
    use windows::core::w;
    unsafe {
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            0,
            KEY_QUERY_VALUE,
            &mut hkey,
        ) != ERROR_SUCCESS
        {
            return false;
        }
        let mut val: u32 = 1;
        let mut cb = std::mem::size_of::<u32>() as u32;
        let mut reg_type = REG_NONE;
        let r = RegQueryValueExW(
            hkey,
            w!("AppsUseLightTheme"),
            None,
            Some(&mut reg_type),
            Some(&mut val as *mut u32 as *mut u8),
            Some(&mut cb),
        );
        let _ = RegCloseKey(hkey);
        r == ERROR_SUCCESS && val == 0
    }
}

/// 从设置构建热键集合；无法解析的条目跳过并记录错误。
pub(crate) fn build_hotkey_specs(s: &settings::Settings) -> Vec<platform::hotkey::HotkeySpec> {
    use platform::hotkey::{parse_hotkey, HotkeyAction, HotkeySpec};

    [
        (HotkeyAction::Main, s.hotkey.as_str()),
        (HotkeyAction::Settings, s.hotkey_settings.as_str()),
        (HotkeyAction::OpenUrl, s.hotkey_open_url.as_str()),
        (HotkeyAction::Topmost, s.hotkey_topmost.as_str()),
        (HotkeyAction::Screenshot, s.hotkey_screenshot.as_str()),
        (HotkeyAction::ScreenshotScreen, s.hotkey_screenshot_screen.as_str()),
        (HotkeyAction::ScreenshotWindow, s.hotkey_screenshot_window.as_str()),
        (HotkeyAction::PinFromClipboard, s.hotkey_pin.as_str()),
        (HotkeyAction::GlobalAnnotation, s.hotkey_annotation.as_str()),
    ]
    .into_iter()
    .filter(|(action, _)| s.screenshot_enabled || !action.is_capture())
    .filter_map(|(action, value)| match parse_hotkey(value) {
        Some((modifiers, vk)) => Some(HotkeySpec {
            action,
            modifiers,
            vk,
        }),
        None => {
            log::error!("热键设置不受支持({action:?}): {value:?}");
            None
        }
    })
    .collect()
}

fn show_target_before_main(app: &AppHandle) {
    let target = platform::paste::capture_target();
    *PASTE_TARGET.lock().unwrap_or_else(|p| p.into_inner()) = target;
    show_main_at_cursor(app);
}

/// 启动全部 Phase 2 平台组件(热键/监听/写入线程/托盘)。
fn start_platform(app: &AppHandle, state: Arc<Mutex<AppState>>) {
    // 剪贴板写入线程
    platform::writer::start();

    // 同步引擎(REST + WS 推送;未配对时静默待机)
    sync::engine::start(app.clone(), state.clone());

    // 剪贴板监听(防环/去抖/过滤)
    let cap_state = state.clone();
    let cap_app = app.clone();
    let alert_app = app.clone();
    let alert_state = state.clone();
    if let Err(e) = platform::monitor::start(
        move |seq| {
            capture::capture(&cap_app, &cap_state, seq);
        },
        move |alert| {
            use platform::monitor::ClipboardAlert;
            match alert {
                ClipboardAlert::Blocked { holder } => {
                    let reason = platform::monitor::busy_message(holder.as_deref());
                    let msg = format!("{reason}，释放后将自动恢复监听。可双击历史记录直接输入单行纯文本。");
                    let _ = alert_app.emit("clipboard-blocked", msg.clone());
                    notify(&alert_app, &alert_state, "剪贴板被占用", &msg);
                    if let Some(tray) = alert_app.tray_by_id("nexclip-tray") {
                        let _ = tray.set_tooltip(Some(msg));
                    }
                }
                ClipboardAlert::Recovered => {
                    let _ = alert_app.emit("clipboard-unblocked", ());
                    if let Some(tray) = alert_app.tray_by_id("nexclip-tray") {
                        let _ = tray.set_tooltip(Some("NexClip - 剪贴板同步".to_string()));
                    }
                }
                ClipboardAlert::CaptureStuck { secs } => {
                    let msg = format!("剪贴板读取已卡住 {secs}s，可能仍在等待占用剪贴板的程序");
                    log::warn!("{msg}");
                    let _ = alert_app.emit("clipboard-watchdog", msg.clone());
                    notify(&alert_app, &alert_state, "剪贴板读取超时", &msg);
                }
            }
        },
    ) {
        log::error!("剪贴板监听启动失败: {e}");
    }

    // 全局热键
    let hot_app = app.clone();
    let specs = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        platform::hotkey::set_excluded_apps(&guard.settings.capture_options.excluded_apps);
        build_hotkey_specs(&guard.settings)
    };
    if let Err(e) = platform::hotkey::start(specs, move |action| {
        match action {
            platform::hotkey::HotkeyAction::Main => toggle_main(&hot_app),
            platform::hotkey::HotkeyAction::Settings => {
                show_settings_window(&hot_app);
            }
            platform::hotkey::HotkeyAction::OpenUrl => {
                // 直达卡片优先:卡片显示中 → 执行卡片主操作(与旧版 OpenCopiedUrl 一致);
                // 否则回退:打开剪贴板里最近一条链接
                let card_visible = hot_app
                    .get_webview_window("toast")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
                let card_action = if card_visible {
                    LAST_SMART_ACTION
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clone()
                } else {
                    None
                };
                if let Some((revision, spec)) = card_action {
                    if let Err(e) = crate::commands::exec_spec(spec) {
                        log::warn!("直达卡片热键执行失败: {e}");
                    }
                    let _ = commands::hide_toast(hot_app.clone(), revision);
                    return;
                }
                // 打开最近一条链接
                let url = {
                    let guard = hot_app.state::<Arc<Mutex<AppState>>>();
                    let guard = guard.lock().unwrap_or_else(|p| p.into_inner());
                    guard
                        .history
                        .query(None, None, false, true, 1, 0)
                        .ok()
                        .and_then(|rows| rows.into_iter().next())
                        .and_then(|row| row.text)
                        .as_deref()
                        .and_then(crate::smart::parse_web_link)
                };
                if let Some(url) = url {
                    if let Err(error) = platform::shell::open_url(url.as_str()) {
                        log::warn!("打开链接热键执行失败: {error}");
                    }
                }
            }
            platform::hotkey::HotkeyAction::Topmost => {
                set_pinned(!pinned(), &hot_app);
            }
            platform::hotkey::HotkeyAction::Screenshot => {
                if screenshot_enabled(&hot_app) {
                    screenshot::begin_capture(&hot_app);
                }
            }
            platform::hotkey::HotkeyAction::ScreenshotScreen => {
                if screenshot_enabled(&hot_app) {
                    screenshot::quick_capture_screen(&hot_app);
                }
            }
            platform::hotkey::HotkeyAction::ScreenshotWindow => {
                if screenshot_enabled(&hot_app) {
                    screenshot::quick_capture_window(&hot_app);
                }
            }
            platform::hotkey::HotkeyAction::GlobalAnnotation => {
                let app = hot_app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = screenshot::toggle_annotation(&app) {
                        log::warn!("切换全局批注失败: {error}");
                    }
                });
            }
            platform::hotkey::HotkeyAction::PinFromClipboard => {
                // 剪贴板贴图:异步命令,投递到 tokio 运行时(不阻塞热键线程)
                let pin_app = hot_app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = crate::commands::pin_from_clipboard(pin_app).await {
                        log::warn!("剪贴板贴图失败: {e}");
                    }
                });
            }
        }
    }) {
        log::error!("全局热键启动失败: {e}");
    }

    // 托盘
    setup_tray(app);
}

/// 截图功能开关(热键线程用)。
fn capture_options(app: &AppHandle) -> settings::CaptureOptions {
    let state = app.state::<Arc<Mutex<AppState>>>();
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    guard.settings.capture_options.clone()
}

fn screenshot_enabled(app: &AppHandle) -> bool {
    let guard = app.state::<Arc<Mutex<AppState>>>();
    let guard = guard.lock().unwrap_or_else(|p| p.into_inner());
    guard.settings.screenshot_enabled
}

fn setup_tray(app: &AppHandle) {
    use tauri::tray::{TrayIconBuilder, TrayIconEvent};

    let Ok(menu) = build_tray_menu(app) else {
        log::error!("托盘菜单创建失败");
        return;
    };
    let mut builder = TrayIconBuilder::with_id("nexclip-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("NexClip - 剪贴板同步")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_target_before_main(app),
            "screenshot" if screenshot_enabled(app) => screenshot::begin_capture(app),
            id @ ("delay-3" | "delay-5" | "delay-10") if screenshot_enabled(app) => {
                screenshot::delay_capture(app, if id == "delay-3" { 3 } else if id == "delay-5" { 5 } else { 10 });
            }
            "toggle_monitor" => {
                // 剪贴板监听启停:切换设置并持久化(capture 入口按此开关过滤)
                {
                    let guard = app.state::<Arc<Mutex<AppState>>>();
                    let mut guard = guard.lock().unwrap_or_else(|p| p.into_inner());
                    guard.settings.monitor_enabled = !guard.settings.monitor_enabled;
                    settings::save_settings(&guard.settings);
                }
                let _ = app.emit("settings-changed", ());
                update_tray_menu(app);
            }
            "restart" => { save_main_size(app); app.restart(); },
            "check_update" => {
                show_settings_window(app);
                let _ = app.emit_to("settings", "settings-navigate", "about");
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let source = app.state::<Arc<Mutex<AppState>>>().lock()
                        .unwrap_or_else(|p| p.into_inner()).settings.update_source.clone();
                    let result = update::check(&source, VERSION).await;
                    let _ = app.emit("update-available", result);
                });
            }
            "settings" => show_settings_window(app),
            "quit" => { save_main_size(app); app.exit(0); },
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                ..
            } = event
            {
                show_target_before_main(tray.app_handle());
            }
        })
        .build(app)
        .map(|_| ())
        .unwrap_or_else(|e| log::error!("托盘创建失败: {e}"));
}

#[cfg(test)]
mod app_icon_tests {
    #[test]
    fn packaged_icons_have_smooth_transparent_corners() {
        let icons = ico::IconDir::read(std::io::Cursor::new(include_bytes!("../icons/icon.ico"))).unwrap();
        for size in [16, 20, 24, 30, 32, 40, 48, 64, 128, 256] {
            assert!(icons.entries().iter().any(|entry| entry.width() == size), "missing {size}px");
        }
        for entry in icons.entries() {
            let icon = entry.decode().unwrap();
            assert_eq!(icon.width(), icon.height());
            let size = icon.width() as usize;
            let alpha = |x: usize, y: usize| icon.rgba_data()[(y * size + x) * 4 + 3];
            for (x, y) in [(0, 0), (size - 1, 0), (0, size - 1), (size - 1, size - 1)] {
                assert_eq!(alpha(x, y), 0, "corner at {size}px");
            }
            assert_eq!(alpha(size / 4, 0), 255, "edge at {size}px");
            assert_eq!(alpha(size / 2, size / 2), 255, "center at {size}px");
            assert!(icon.rgba_data().chunks_exact(4).any(|pixel| (1..255).contains(&pixel[3])));
        }
    }
}

/// 构建托盘菜单(截图项显示当前设置的热键)。
fn build_tray_menu(app: &AppHandle) -> Result<tauri::menu::Menu<tauri::Wry>, tauri::Error> {
    use tauri::menu::{CheckMenuItem, Menu, MenuItem};
    let (screenshot_hotkey, monitor_enabled) = {
        let state = app.state::<Arc<Mutex<AppState>>>();
        let state = state.lock().unwrap_or_else(|p| p.into_inner());
        let settings = &state.settings;
        (settings.hotkey_screenshot.clone(), settings.monitor_enabled)
    };
    let show = MenuItem::with_id(app, "show", "显示剪贴板", true, None::<&str>)?;
    let enabled = screenshot_enabled(app);
    let shot = MenuItem::with_id(app, "screenshot", format!("截图 ({screenshot_hotkey})"), enabled, None::<&str>)?;
    let delay = tauri::menu::Submenu::new(app, "延时截图", enabled)?;
    for seconds in [3, 5, 10] {
        delay.append(&MenuItem::with_id(app, format!("delay-{seconds}"), format!("{seconds} 秒"), true, None::<&str>)?)?;
    }
    let monitor = CheckMenuItem::with_id(
        app, "toggle_monitor", "剪贴板监听", true, monitor_enabled, None::<&str>,
    )?;
    let restart = MenuItem::with_id(app, "restart", "重启 NexClip", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check_update", "检查更新", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    Menu::with_items(app, &[&show, &shot, &delay, &monitor, &restart, &check_update, &settings_item, &quit])
}

/// 重建托盘菜单。调用前应释放 AppState 锁。
pub(crate) fn update_tray_menu(app: &AppHandle) {
    let Ok(menu) = build_tray_menu(app) else { return };
    if let Some(tray) = app.tray_by_id("nexclip-tray") {
        let _ = tray.set_menu(Some(menu));
    }
}


/// 极简文件日志器:追加写 %LOCALAPPDATA%/NexClip/logs/nexclip.log(5MB 轮转)。
struct FileLogger {
    file: Mutex<Option<std::fs::File>>,
    path: std::path::PathBuf,
}

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Info
    }
    fn log(&self, record: &log::Record) {
        let mut guard = self.file.lock().unwrap_or_else(|p| p.into_inner());
        // 轮转:超过 5MB 换 .old
        if let Ok(meta) = std::fs::metadata(&self.path) {
            if meta.len() > 5 * 1024 * 1024 {
                let old = self.path.with_extension("old.log");
                let _ = std::fs::rename(&self.path, old);
                *guard = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)
                    .ok();
            }
        }
        if guard.is_none() {
            *guard = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
                .ok();
        }
        let ts = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S");
        let line = format!("[{ts}] [{}] {}: {}\n", record.level(), record.target(), record.args());
        if let Some(f) = guard.as_mut() {
            let _ = std::io::Write::write_all(f, line.as_bytes());
        }
    }
    fn flush(&self) {}
}

/// 初始化文件日志(启动最早一步;失败则静默降级为无日志)。
fn init_file_logger() {
    let dir = std::path::PathBuf::from(
        std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into()),
    )
    .join("NexClip")
    .join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("nexclip.log");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ok();
    let _ = log::set_boxed_logger(Box::new(FileLogger {
        file: Mutex::new(file),
        path,
    }));
    log::set_max_level(log::LevelFilter::Info);
}

pub fn run() {
    init_file_logger();
    let settings = settings::load_settings();
    // 每次启动按设置重写启动项:安装路径变化/注册表被清理时自动修复。
    if let Err(e) = platform::autostart::apply(settings.boot_start_enabled) {
        log::warn!("应用开机自启设置失败: {e}");
    }
    let storage_dir = settings::resolve_storage_dir(&settings.storage_dir);
    let history = match history::HistoryStore::open(&storage_dir) {
        Ok(h) => h,
        Err(e) => {
            log::error!("打开历史库失败: {e}");
            panic!("无法打开历史库: {e}");
        }
    };
    history.bind_server(&settings.server_url).expect("初始化历史同步服务器失败");
    history.set_max_entries(settings.max_history);
    if settings.retention_days > 0 {
        if let Err(e) = history.prune_older_than(settings.retention_days) {
            log::warn!("按保留天数清理历史失败: {e}");
        }
    }

    log::info!("NexClip(Tauri)启动,版本 {}", VERSION);
    let state = Arc::new(Mutex::new(AppState {
        settings,
        history,
        sync_status: Mutex::new("not_configured".into()),
    }));
    let setup_state = state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 第二实例启动:唤起主窗口
            show_main_at_cursor(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .manage(state)
        .manage(ui_lifecycle::UiLifecycle::default())
        .on_menu_event(|app, event| {
            commands::handle_pin_context_menu_event(app, event.id().as_ref());
        })
        // 贴图窗口移动/缩放时同步工具条位置;贴上销毁时连带关闭工具条
        .on_window_event(|window, event| {
            let label = window.label();
            if label == "settings" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
                return;
            }
            // 主剪贴板弹窗禁止最大化/全屏:无边框窗口被 Aero Snap 拖到屏幕边缘
            // 或双击拖拽区时系统会自行最大化,这里检测到就立刻还原回原尺寸。
            if label == "main" {
                match event {
                    tauri::WindowEvent::Resized(size) => {
                        if let Some(monitor) = window.current_monitor().ok().flatten() {
                            let max = monitor.size();
                            // 占满整个显示器即视为最大化(留 8px 容差给 DPI 取整)
                            if size.width + 8 >= max.width && size.height + 8 >= max.height {
                                log::debug!("主窗口被最大化,还原到原尺寸");
                                let _ = window.unmaximize();
                            }
                        }
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        let close_to_tray = {
                            let state = window
                                .app_handle()
                                .state::<Arc<Mutex<AppState>>>();
                            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
                            guard.settings.close_to_tray
                        };
                        if close_to_tray {
                            api.prevent_close();
                            hide_main(window.app_handle());
                        } else {
                            // 关闭到托盘关闭时,关闭主窗等于退出应用(托盘不应留下无窗进程)
                            api.prevent_close();
                            save_main_size(window.app_handle());
                            window.app_handle().exit(0);
                        }
                    }
                    _ => {}
                }
                return;
            }
            let Some(rest) = label.strip_prefix("pin-") else { return };
            if rest.starts_with("tools-") {
                return;
            }
            let pin_id = rest.to_string();
            let app = window.app_handle().clone();
            match event {
                tauri::WindowEvent::CloseRequested { .. } => {
                    commands::mark_pin_close_requested(&pin_id);
                }
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    commands::sync_pin_tools(&app, &pin_id);
                }
                tauri::WindowEvent::Destroyed => {
                    commands::clear_pin_close_requested(&pin_id);
                    commands::deselect_pin(&app, &pin_id);
                    commands::forget_pin_tools(&pin_id);
                    if let Some(t) = app.get_webview_window(&format!("pin-tools-{pin_id}")) {
                        let _ = t.close();
                    }
                }
                _ => {}
            }
        })
        // 冻结帧/贴图自定义协议:内存直出,免 asset scope 与磁盘 IO
        .register_uri_scheme_protocol("nexclip-frame", |_ctx, request| {
            let path = request.uri().path().to_string();
            match screenshot::serve_frame_request(&path) {
                Ok(data) => tauri::http::Response::builder()
                    .header("Content-Type", "image/png")
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cache-Control", "no-store")
                    .body(data)
                    .unwrap_or_else(|_| tauri::http::Response::builder().status(500).body(Vec::new()).unwrap()),
                Err(e) => {
                    log::warn!("帧协议请求失败({path}): {e}");
                    tauri::http::Response::builder()
                        .status(404)
                        .body(Vec::new())
                        .unwrap()
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            commands::start_pin_visibility_guard(handle.clone());
            start_platform(&handle, setup_state.clone());
            // 仅在主实例启动时跟随一次，呼出剪贴板或保存设置时不触发。
            platform::remote_clipboard::start_uu_if_enabled(&handle);
            // 启动时是否直接显示主窗:startMinimized=false 且不是开机自启时显示一次。
            let start_minimized = {
                let guard = setup_state.lock().unwrap_or_else(|p| p.into_inner());
                guard.settings.start_minimized
            };
            let launched_by_autostart = std::env::args().any(|a| a == "--autostart");
            if !start_minimized && !launched_by_autostart {
                show_main_at_cursor(&handle);
            }
            tauri::async_runtime::spawn(update::scheduled_checks(handle.clone(), setup_state.clone()));
            // 预创建截图覆盖窗(消除首次触发冷启动)
            screenshot::preload_overlays(&handle);
            // 启动时按应用检查缓存版本。程序已经移除或提取失败时保留原图标。
            let back_app = handle.clone();
            let back_state = setup_state;
            tauri::async_runtime::spawn_blocking(move || {
                // 图标提取会访问磁盘/Shell,不能放在全局状态锁内:否则启动扫描期间
                // 所有历史查询和远端入库都会排队,表现为弹窗卡死几十秒。
                let rows = {
                    let guard = back_state.lock().unwrap_or_else(|p| p.into_inner());
                    guard.history.source_icons_by_path().unwrap_or_default()
                };
                let mut count = 0usize;
                for (path, previous) in rows {
                    let Some(icon) = crate::platform::app_icon::get_or_create(&path) else {
                        continue;
                    };
                    if previous.as_ref() == Some(&icon) {
                        continue;
                    }
                    let guard = back_state.lock().unwrap_or_else(|p| p.into_inner());
                    count += guard.history.set_source_icon_for_path(&path, &icon).unwrap_or(0);
                }
                if count > 0 {
                    log::info!("已为 {count} 条存量历史回填来源图标");
                    let _ = back_app.emit("history-refresh", ());
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::history_query,
            commands::history_detail,
            commands::history_thumbnail,
            commands::history_image_path,
            ui_lifecycle::main_ui_state,
            ui_lifecycle::main_ui_save,
            ui_lifecycle::main_ui_ready,
            commands::history_count,
            commands::history_delete,
            commands::history_toggle_star,
            commands::history_update_remark,
            commands::history_update_text,
            commands::history_clear,
            commands::history_stats,
            commands::history_cleanup_count,
            commands::history_known_tags,
            commands::history_entry_tags,
            commands::history_set_tags,
            commands::history_delete_batch,
            commands::history_undo_delete,
            commands::settings_get,
            commands::settings_set,
            commands::ocr_engines_list,
            commands::ocr_engine_download,
            commands::ocr_engine_cancel_download,
            commands::ocr_engine_download_state,
            commands::ocr_engine_remove,
            commands::open_in_explorer,
            commands::pick_folder,
            commands::pick_images,
            commands::pick_files,
            commands::list_user_processes,
            platform::remote_clipboard::remote_clipboard_status,
            platform::remote_clipboard::launch_remote_client,
            commands::app_info,
            commands::devices_cached,
            commands::check_update,
            commands::update_check_state,
            commands::download_update,
            commands::update_download_state,
            commands::cancel_update_download,
            commands::run_update_installer,
            commands::open_settings,
            commands::copy_item,
            commands::paste_item,
            clipboard_tools::history_ocr,
            clipboard_tools::history_drag_out,
            privacy::privacy_status,
            privacy::privacy_pause_monitor,
            privacy::privacy_resume_monitor,
            privacy::privacy_set_sensitive_clear,
            commands::set_pinned,
            commands::hide_main,
            commands::toggle_main,
            commands::sync_get_state,
            commands::sync_pair_create,
            commands::sync_pair_confirm,
            commands::sync_pair_revoke,
            commands::sync_test_connection,
            commands::sync_send_text,
            commands::sync_send_file,
            commands::sync_pending_file_offers,
            commands::sync_respond_file_offer,
            commands::sync_cancel_file_transfer,
            commands::transfer_files_query,
            commands::download_transfer_file,
            commands::sync_remove_device,
            commands::sync_rename_device,
            commands::sync_devices_refresh,
            commands::smart_detect,
            platform::browsers::list_link_browsers,
            platform::browsers::open_link_in_browser,
            commands::get_netdisk_clients,
            commands::smart_exec,
            commands::chat_query,
        commands::chat_clear,
        commands::save_image_as,
            commands::hide_toast,
            commands::screenshot_overlay_ready,
            commands::screenshot_cancel,
            commands::screenshot_copy,
            screenshot::screenshot_refresh,
            commands::screenshot_ocr,
            commands::screenshot_formula,
            commands::screenshot_save,
            commands::screenshot_pin,
            commands::pin_from_clipboard,
            commands::pin_history_item,
            commands::screenshot_pending_start,
            commands::window_at_point,
            commands::screenshot_quick_screen,
            commands::screenshot_quick_window,
            commands::scroll_capture_start,
            commands::pin_close,
            commands::pin_annotation_save,
            commands::pin_annotation_get,
            commands::pin_edit_state,
            commands::pin_apply_adjustments,
            commands::pin_transform,
            commands::pin_tools_show,
            commands::pin_tools_state,
            commands::pin_tools_present,
            commands::pin_tools_scale_menu,
            commands::pin_set_shadow,
            commands::pin_show_context_menu,
            commands::pin_replace_from_clipboard,
            commands::pin_replace_from_file,
            commands::pin_replace_image_data,
            commands::pin_selection,
            commands::pin_move_selection,
            commands::pin_open_folder,
            commands::pin_set_scale,
            commands::pin_set_scale_abs,
            commands::pin_image_path,
            commands::pin_text_get,
            commands::pin_copy,
            commands::pin_save,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
