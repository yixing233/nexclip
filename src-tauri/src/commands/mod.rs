//! Tauri IPC 命令层:前端 ↔ Rust 数据层的唯一入口。
//!
//! 序列化为 camelCase(serde rename),前端 TS 类型与之对应。

use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::clipboard::files_meta::FileInfoDto;
use crate::history::HistoryItem;
use crate::settings;
use crate::AppState;

type SharedState = Arc<Mutex<AppState>>;
mod history_images;

static PIN_CLOSE_REQUESTED: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> =
    std::sync::OnceLock::new();

fn pin_close_requested() -> &'static Mutex<std::collections::HashSet<String>> {
    PIN_CLOSE_REQUESTED.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

pub fn mark_pin_close_requested(pin_id: &str) {
    pin_close_requested().lock().unwrap_or_else(|p| p.into_inner()).insert(pin_id.to_string());
}

pub fn clear_pin_close_requested(pin_id: &str) {
    pin_close_requested().lock().unwrap_or_else(|p| p.into_inner()).remove(pin_id);
}

fn is_pin_close_requested(pin_id: &str) -> bool {
    pin_close_requested().lock().unwrap_or_else(|p| p.into_inner()).contains(pin_id)
}

fn restore_pin_window_if_hidden(window: &tauri::WebviewWindow<tauri::Wry>) {
    let minimized = window.is_minimized().unwrap_or(false);
    let visible = window.is_visible().unwrap_or(true);
    let cloaked = pin_window_is_cloaked(window);
    if !pin_needs_visibility_restore(visible, minimized, cloaked, false) {
        return;
    }

    if minimized {
        let _ = window.unminimize();
    }
    if !visible || cloaked {
        let _ = window.show();
    }
    if window.is_always_on_top().unwrap_or(true) {
        force_pin_window_visible_and_topmost(window, cloaked);
    }
}

fn pin_window_is_cloaked(window: &tauri::WebviewWindow<tauri::Wry>) -> bool {
    #[cfg(windows)]
    {
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        let hwnd = windows::Win32::Foundation::HWND(hwnd.0);
        let mut cloaked = 0u32;
        return unsafe {
            windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                hwnd,
                windows::Win32::Graphics::Dwm::DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut _,
                std::mem::size_of::<u32>() as u32,
            )
            .is_ok()
                && cloaked != 0
        };
    }

    #[cfg(not(windows))]
    false
}

#[cfg(windows)]
fn force_pin_window_visible_and_topmost(window: &tauri::WebviewWindow<tauri::Wry>, cloaked: bool) {
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOMOVE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_SHOWWINDOW,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    // Tauri's HWND comes from a newer `windows` crate version than this crate's Win32 APIs.
    let hwnd = windows::Win32::Foundation::HWND(hwnd.0);
    unsafe {
        if cloaked {
            let uncloaked = 0u32;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_CLOAK,
                &uncloaked as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );
        }
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

#[cfg(not(windows))]
fn force_pin_window_visible_and_topmost(_window: &tauri::WebviewWindow<tauri::Wry>, _cloaked: bool) {}

#[cfg(windows)]
fn disable_pin_window_rounding(window: &tauri::WebviewWindow<tauri::Wry>) {
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWM_WINDOW_CORNER_PREFERENCE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    // Tauri's HWND comes from a newer `windows` crate version than this crate's Win32 APIs.
    let hwnd = windows::Win32::Foundation::HWND(hwnd.0);
    let preference = DWMWCP_DONOTROUND;
    let _ = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const DWM_WINDOW_CORNER_PREFERENCE as *const _,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        )
    };
}

#[cfg(not(windows))]
fn disable_pin_window_rounding(_window: &tauri::WebviewWindow<tauri::Wry>) {}

fn at_pin_corner(corner: &str) -> bool {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    if !matches!(corner, "nw" | "sw" | "ne" | "se") { return false; }
    unsafe {
        let mut p = POINT::default();
        if GetCursorPos(&mut p).is_err() { return false; }
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !GetMonitorInfoW(MonitorFromPoint(p, MONITOR_DEFAULTTONEAREST), &mut info).as_bool() { return false; }
        let r = info.rcMonitor;
        let x = if corner.ends_with('w') { r.left } else { r.right - 1 };
        let y = if corner.starts_with('n') { r.top } else { r.bottom - 1 };
        (p.x - x).abs() < 3 && (p.y - y).abs() < 3
    }
}

pub fn start_pin_visibility_guard(app: AppHandle) {
    use tauri::Manager;

    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(100));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut hidden = std::collections::HashSet::<String>::new();
        let mut ticks = 0u8;

        loop {
            interval.tick().await;
            let windows = app.webview_windows();
            if !windows.keys().any(|k| k.starts_with("pin-")) {
                hidden.clear();
                ticks = 0;
                continue;
            }
            let corner = crate::capture_options(&app).pin_corner;
            let hit = !crate::screenshot::in_session() && at_pin_corner(&corner);
            ticks = if hit { ticks.saturating_add(1) } else { 0 };
            hidden.retain(|k| windows.contains_key(k));
            if corner.is_empty() || (ticks == 6 && !hidden.is_empty()) {
                hidden.clear();
            } else if ticks == 6 {
                for (label, window) in &windows {
                    if label.starts_with("pin-") && !label.starts_with("pin-tools-") && window.hide().is_ok() {
                        hidden.insert(label.clone());
                        if let Some(tools) = windows.get(&format!("pin-tools-{}", &label[4..])) { let _ = tools.hide(); }
                    }
                }
            }
            for (label, window) in windows {
                if hidden.contains(&label) { continue; }
                let Some(pin_id) = label.strip_prefix("pin-") else { continue };
                if pin_id.starts_with("tools-") {
                    continue;
                }

                if is_pin_close_requested(pin_id) {
                    continue;
                }
                restore_pin_window_if_hidden(&window);
                if pin_tools_state(pin_id.to_string()).visible {
                    if let Some(tools) = app.get_webview_window(&format!("pin-tools-{pin_id}")) {
                        restore_pin_window_if_hidden(&tools);
                    }
                }
            }
        }
    });
}

fn pin_needs_visibility_restore(
    visible: bool,
    minimized: bool,
    cloaked: bool,
    close_requested: bool,
) -> bool {
    !close_requested && (!visible || minimized || cloaked)
}

/// 前端视图模型:history 结构 + 解析后的文件列表 + 前端友好的时间戳。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItemDto {
    pub id: i64,
    pub server_id: Option<i64>,
    pub entry_type: String,
    pub text: Option<String>,
    pub html: Option<String>,
    pub image_path: Option<String>,
    pub image_ref: Option<String>,
    /// 文件列表(camelCase DTO;库里存的是 PascalCase,这里做转换)
    pub files: Vec<FileInfoDto>,
    pub device_id: String,
    pub device_name: Option<String>,
    /// 设备平台(Android / Windows / Web …),来自 devices_cache.json;
    /// 用于列表里区分手机/电脑/网页图标。缓存缺失时为 None。
    pub device_platform: Option<String>,
    pub source_app_name: Option<String>,
    pub source_app_path: Option<String>,
    pub source_app_icon: Option<String>,
    /// UTC 毫秒时间戳
    pub created_at: i64,
    pub origin: i32,
    pub starred: bool,
    pub remark: Option<String>,
    pub is_link: bool,
    /// 图片原始体积超过同步上限(10MB):仅本地保存,不参与同步。
    pub oversized: bool,
    pub is_manual: bool,
    pub text_truncated: bool,
}

/// 设备 id → 平台 的映射(来自 devices_cache.json,查询时读一次)。
pub(crate) type PlatformMap = std::collections::HashMap<String, String>;

/// 读取设备平台映射(缓存文件缺失/损坏时返回空表,不影响列表查询)。
fn load_platform_map(state: &State<SharedState>) -> PlatformMap {
    let path = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        settings::devices_cache_file_path(&settings::resolve_storage_dir(&guard.settings.storage_dir))
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return PlatformMap::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<DeviceInfoDto>>(&text) else {
        return PlatformMap::new();
    };
    list.into_iter()
        .filter_map(|d| {
            let platform = d.platform.filter(|p| !p.trim().is_empty())?;
            Some((d.id.to_lowercase(), platform))
        })
        .collect()
}

pub(crate) fn to_dto(item: HistoryItem) -> HistoryItemDto {
    to_dto_with_platform(item, None)
}

/// 带设备平台信息的 DTO 转换(列表查询用;事件广播拿不到映射时传 None)。
pub(crate) fn to_dto_with_platform(
    item: HistoryItem,
    platforms: Option<&PlatformMap>,
) -> HistoryItemDto {
    let device_platform = platforms
        .and_then(|m| m.get(&item.device_id.to_lowercase()).cloned());
    HistoryItemDto {
        id: item.id,
        server_id: item.server_id,
        entry_type: item.entry_type.clone(),
        text: item.text.clone(),
        html: item.html.clone(),
        image_path: item.image_path.clone(),
        image_ref: item.image_ref.clone(),
        files: item.files().into_iter().map(FileInfoDto::from).collect(),
        device_id: item.device_id.clone(),
        device_name: item.device_name.clone(),
        device_platform,
        source_app_name: item.source_app_name.clone(),
        source_app_path: item.source_app_path.clone(),
        source_app_icon: item.source_app_icon.clone(),
        created_at: item.created_at_millis(),
        origin: item.origin,
        starred: item.starred,
        remark: item.remark.clone(),
        is_link: item.entry_type == crate::history::TYPE_TEXT
            && item.text.as_deref().and_then(crate::smart::parse_web_link).is_some(),
        oversized: item.oversized,
        is_manual: item.is_manual(),
        text_truncated: false,
    }
}

fn with_history<T>(
    state: &State<SharedState>,
    f: impl FnOnce(&crate::history::HistoryStore) -> Result<T, rusqlite::Error>,
) -> Result<T, String> {
    let guard = state
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    f(&guard.history).map_err(|e| e.to_string())
}

/// 查询历史(新→旧)。
#[tauri::command]
pub fn history_query(
    state: State<SharedState>,
    search: Option<String>,
    entry_type: Option<String>,
    starred_only: Option<bool>,
    url_only: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
    summaries: Option<bool>,
) -> Result<Vec<HistoryItemDto>, String> {
    let summaries = summaries.unwrap_or(false);
    let max_limit = if summaries { 10001 } else { 2000 };
    let items = with_history(&state, |h| {
        if summaries {
            h.query_summaries(
                search.as_deref(),
                entry_type.as_deref(),
                starred_only.unwrap_or(false),
                url_only.unwrap_or(false),
                limit.unwrap_or(50).clamp(1, max_limit),
                offset.unwrap_or(0).max(0),
            )
        } else {
            h.query(
                search.as_deref(),
                entry_type.as_deref(),
                starred_only.unwrap_or(false),
                url_only.unwrap_or(false),
                limit.unwrap_or(50).clamp(1, max_limit),
                offset.unwrap_or(0).max(0),
            )
        }
    })?;
    let platforms = load_platform_map(&state);
    Ok(items
        .into_iter()
        .map(|it| {
            let mut dto = to_dto_with_platform(it, Some(&platforms));
            if summaries {
                dto.text_truncated = dto.text.as_deref().is_some_and(|text| text.chars().count() > 512);
                if dto.text_truncated { dto.text = dto.text.map(|text| text.chars().take(512).collect()); }
            }
            dto
        })
        .collect())
}

#[tauri::command]
pub fn history_detail(state: State<SharedState>, id: i64) -> Result<HistoryItemDto, String> {
    let item = item_by_id(state.inner(), id)?;
    Ok(to_dto_with_platform(item, Some(&load_platform_map(&state))))
}

#[tauri::command]
pub async fn history_thumbnail(state: State<'_, SharedState>, id: i64) -> Result<String, String> {
    history_images::resolve(state.inner(), id, true).await
}

#[tauri::command]
pub async fn history_image_path(state: State<'_, SharedState>, id: i64) -> Result<String, String> {
    history_images::resolve(state.inner(), id, false).await
}

pub(crate) async fn ready_item(state: &SharedState, id: i64) -> Result<HistoryItem, String> {
    let mut item = item_by_id(state, id)?;
    if item.entry_type == "Image" && !item.image_path.as_deref().is_some_and(|p| std::path::Path::new(p).is_file()) {
        item.image_path = Some(history_images::resolve(state, id, false).await?);
    }
    Ok(item)
}

#[tauri::command]
pub fn history_count(state: State<SharedState>) -> Result<i64, String> {
    with_history(&state, |h| Ok(h.count()))
}

/// 计算缩减历史条数或保留天数时预计删除的未收藏条目数量。
#[tauri::command]
pub fn history_cleanup_count(
    state: State<SharedState>,
    max_history: Option<i64>,
    retention_days: Option<i64>,
) -> Result<i64, String> {
    with_history(&state, |h| h.cleanup_count(max_history, retention_days))
}

#[tauri::command]
pub fn history_known_tags(
    state: State<SharedState>,
) -> Result<Vec<String>, String> {
    with_history(&state, |h| h.known_tags())
}

#[tauri::command]
pub fn history_entry_tags(
    state: State<SharedState>,
    id: i64,
) -> Result<Vec<String>, String> {
    with_history(&state, |h| h.entry_tags(id))
}

#[tauri::command]
pub fn history_set_tags(
    state: State<SharedState>,
    id: i64,
    tags: Vec<String>,
) -> Result<(), String> {
    with_history(&state, |h| h.set_tags(id, &tags))
}

/// 批量删除历史并返回短期撤销令牌。
#[tauri::command]
pub fn history_delete_batch(state: State<SharedState>, ids: Vec<i64>) -> Result<String, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    guard
        .history
        .delete_batch(&ids)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn history_undo_delete(state: State<SharedState>, token: String) -> Result<(), String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    guard
        .history
        .undo_delete(&token)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn history_delete(state: State<SharedState>, id: i64) -> Result<(), String> {
    with_history(&state, |h| h.delete(id))
}

#[tauri::command]
pub fn history_toggle_star(
    state: State<SharedState>,
    id: i64,
    starred: bool,
) -> Result<(), String> {
    with_history(&state, |h| h.toggle_star(id, starred))
}

#[tauri::command]
pub fn history_update_remark(
    state: State<SharedState>,
    id: i64,
    remark: Option<String>,
) -> Result<(), String> {
    with_history(&state, |h| h.update_remark(id, remark.as_deref()))
}

/// 编辑条目文本(仅本地;拼音检索串由 store 自动重算)。
#[tauri::command]
pub fn history_update_text(state: State<SharedState>, id: i64, text: String) -> Result<(), String> {
    with_history(&state, |h| h.update_text(id, &text))
}

/// 清空历史(keep_starred 默认 true)。
#[tauri::command]
pub fn history_clear(state: State<SharedState>, keep_starred: Option<bool>) -> Result<(), String> {
    with_history(&state, |h| h.clear(keep_starred.unwrap_or(true)))
}

/// 清空本机聊天记录，可同时清空文件互传记录。返回删除条数。
#[tauri::command]
pub fn chat_clear(
    state: State<SharedState>,
    include_transfer_files: Option<bool>,
) -> Result<usize, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let mut removed = guard.history.clear_chat().map_err(|e| e.to_string())?;
    if include_transfer_files.unwrap_or(true) {
        removed += guard.history.clear_transfer_files().map_err(|e| e.to_string())?;
    }
    Ok(removed)
}

/// 把历史图片另存为(系统"另存为"对话框)。返回保存路径,用户取消返回 None。
#[tauri::command]
pub async fn save_image_as(state: State<'_, SharedState>, id: i64) -> Result<Option<String>, String> {
    let item = ready_item(state.inner(), id).await?;
    if item.entry_type != "Image" {
        return Err("该条目不是图片".into());
    }
    let src = item.image_path.clone().ok_or("图片缓存缺失")?;
    let stem = std::path::Path::new(&src)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image")
        .to_string();
    let Some(dest) = save_png_dialog(&stem, "")? else {
        return Ok(None);
    };
    std::fs::copy(&src, &dest).map_err(|e| format!("保存失败: {e}"))?;
    Ok(Some(dest))
}

// ---- 设置 ----

/// 设置快照(auth_token 不出后端)。字段与旧版设置页对齐。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsDto {
    pub server_url: String,
    pub is_paired: bool,
    pub device_id: String,
    pub device_name: String,
    pub hotkey: String,
    pub hotkey_settings: String,
    pub hotkey_open_url: String,
    pub hotkey_topmost: String,
    pub hotkey_screenshot: String,
    pub hotkey_screenshot_screen: String,
    pub hotkey_screenshot_window: String,
    pub hotkey_pin: String,
    pub hotkey_annotation: String,
    pub screenshot_enabled: bool,
    pub capture_options: settings::CaptureOptions,
    pub screenshot_save_dir: String,
    pub ocr_engine: String,
    pub theme_mode: String,
    pub icon_library: String,
    pub monitor_enabled: bool,
    pub app_filter_enabled: bool,
    pub remote_clipboard_isolation: settings::RemoteClipboardIsolation,
    pub uu_follow_startup: bool,
    pub custom_filtered_processes: Vec<String>,
    pub auto_paste: bool,
    pub notify_enabled: bool,
    pub copy_direct_enabled: bool,
    pub smart_color_enabled: bool,
    pub smart_path_enabled: bool,
    pub smart_deep_link_enabled: bool,
    pub smart_netdisk_enabled: bool,
    pub smart_url_enabled: bool,
    pub entry_quick_actions: Vec<String>,
    pub max_history: i64,
    pub remember_scroll_position: bool,
    pub rich_text_enabled: bool,
    pub window_position_mode: String,
    pub retention_days: i64,
    pub paste_key: String,
    pub storage_dir: String,
    pub boot_start_enabled: bool,
    pub start_minimized: bool,
    pub close_to_tray: bool,
    pub auto_check_update: bool,
    pub auto_install_update: bool,
    pub update_source: String,
    /// 实际生效的数据目录(解析默认值后)
    pub resolved_storage_dir: String,
}

#[tauri::command]
pub fn settings_get(state: State<SharedState>) -> Result<SettingsDto, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let s = &guard.settings;
    Ok(SettingsDto {
        server_url: s.server_url.clone(),
        is_paired: s.is_paired,
        device_id: s.device_id.clone(),
        device_name: s.device_name.clone(),
        hotkey: s.hotkey.clone(),
        hotkey_settings: s.hotkey_settings.clone(),
        hotkey_open_url: s.hotkey_open_url.clone(),
        hotkey_topmost: s.hotkey_topmost.clone(),
        hotkey_screenshot: s.hotkey_screenshot.clone(),
        hotkey_screenshot_screen: s.hotkey_screenshot_screen.clone(),
        hotkey_screenshot_window: s.hotkey_screenshot_window.clone(),
        hotkey_pin: s.hotkey_pin.clone(),
        hotkey_annotation: s.hotkey_annotation.clone(),
        screenshot_enabled: s.screenshot_enabled,
        capture_options: s.capture_options.clone(),
        screenshot_save_dir: s.screenshot_save_dir.clone(),
        ocr_engine: s.ocr_engine.clone(),
        theme_mode: s.theme_mode.clone(),
        icon_library: s.icon_library.clone(),
        monitor_enabled: s.monitor_enabled,
        app_filter_enabled: s.app_filter_enabled,
        remote_clipboard_isolation: s.remote_clipboard_isolation,
        uu_follow_startup: s.uu_follow_startup,
        custom_filtered_processes: s.custom_filtered_processes.clone(),
        auto_paste: s.auto_paste,
        notify_enabled: s.notify_enabled,
        copy_direct_enabled: s.copy_direct_enabled,
        smart_color_enabled: s.smart_color_enabled,
        smart_path_enabled: s.smart_path_enabled,
        smart_deep_link_enabled: s.smart_deep_link_enabled,
        smart_netdisk_enabled: s.smart_netdisk_enabled,
        smart_url_enabled: s.smart_url_enabled,
        entry_quick_actions: s.entry_quick_actions.clone(),
        max_history: s.max_history,
        remember_scroll_position: s.remember_scroll_position,
        rich_text_enabled: s.rich_text_enabled,
        window_position_mode: s.window_position_mode.clone(),
        retention_days: s.retention_days,
        paste_key: s.paste_key.clone(),
        storage_dir: s.storage_dir.clone(),
        boot_start_enabled: s.boot_start_enabled,
        start_minimized: s.start_minimized,
        close_to_tray: s.close_to_tray,
        auto_check_update: s.auto_check_update,
        auto_install_update: s.auto_install_update,
        update_source: s.update_source.clone(),
        resolved_storage_dir: settings::resolve_storage_dir(&s.storage_dir)
            .to_string_lossy()
            .into_owned(),
    })
}

/// 设置补丁:只应用携带的字段(None = 保持原值)。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsPatch {
    pub server_url: Option<String>,
    pub device_name: Option<String>,
    pub hotkey: Option<String>,
    pub hotkey_settings: Option<String>,
    pub hotkey_open_url: Option<String>,
    pub hotkey_topmost: Option<String>,
    pub hotkey_screenshot: Option<String>,
    pub hotkey_screenshot_screen: Option<String>,
    pub hotkey_screenshot_window: Option<String>,
    pub hotkey_pin: Option<String>,
    pub hotkey_annotation: Option<String>,
    pub screenshot_enabled: Option<bool>,
    pub capture_options: Option<settings::CaptureOptions>,
    pub screenshot_save_dir: Option<String>,
    pub ocr_engine: Option<String>,
    pub theme_mode: Option<String>,
    pub icon_library: Option<String>,
    pub monitor_enabled: Option<bool>,
    pub app_filter_enabled: Option<bool>,
    pub remote_clipboard_isolation: Option<settings::RemoteClipboardIsolation>,
    pub uu_follow_startup: Option<bool>,
    pub custom_filtered_processes: Option<Vec<String>>,
    pub auto_paste: Option<bool>,
    pub notify_enabled: Option<bool>,
    pub copy_direct_enabled: Option<bool>,
    pub smart_color_enabled: Option<bool>,
    pub smart_path_enabled: Option<bool>,
    pub smart_deep_link_enabled: Option<bool>,
    pub smart_netdisk_enabled: Option<bool>,
    pub smart_url_enabled: Option<bool>,
    pub entry_quick_actions: Option<Vec<String>>,
    pub max_history: Option<i64>,
    pub remember_scroll_position: Option<bool>,
    pub rich_text_enabled: Option<bool>,
    pub window_position_mode: Option<String>,
    pub retention_days: Option<i64>,
    pub paste_key: Option<String>,
    pub storage_dir: Option<String>,
    pub boot_start_enabled: Option<bool>,
    pub start_minimized: Option<bool>,
    pub close_to_tray: Option<bool>,
    pub auto_check_update: Option<bool>,
    pub auto_install_update: Option<bool>,
    pub update_source: Option<String>,
}

impl Default for SettingsPatch {
    fn default() -> Self {
        SettingsPatch {
            server_url: None,
            device_name: None,
            hotkey: None,
            hotkey_settings: None,
            hotkey_open_url: None,
            hotkey_topmost: None,
            hotkey_screenshot: None,
            hotkey_screenshot_screen: None,
            hotkey_screenshot_window: None,
            hotkey_pin: None,
            hotkey_annotation: None,
            screenshot_enabled: None,
            capture_options: None,
            screenshot_save_dir: None,
            ocr_engine: None,
            theme_mode: None,
            icon_library: None,
            monitor_enabled: None,
            app_filter_enabled: None,
            remote_clipboard_isolation: None,
            uu_follow_startup: None,
            custom_filtered_processes: None,
            auto_paste: None,
            notify_enabled: None,
            copy_direct_enabled: None,
            smart_color_enabled: None,
            smart_path_enabled: None,
            smart_deep_link_enabled: None,
            smart_netdisk_enabled: None,
            smart_url_enabled: None,
            entry_quick_actions: None,
            max_history: None,
            remember_scroll_position: None,
            rich_text_enabled: None,
            window_position_mode: None,
            retention_days: None,
            paste_key: None,
            storage_dir: None,
            boot_start_enabled: None,
            start_minimized: None,
            close_to_tray: None,
            auto_check_update: None,
            auto_install_update: None,
            update_source: None,
        }
    }
}

/// 更新设置并持久化;带副作用的字段(条目上限/保留天数/储存目录)立即生效。
/// 保存后向全部窗口广播 `settings-changed`(前端据此刷新主题等)。
#[tauri::command]
pub fn settings_set(
    app: AppHandle,
    state: State<SharedState>,
    patch: SettingsPatch,
) -> Result<(), String> {
    use crate::platform::hotkey::parse_hotkey;

    fn apply_hotkey_setting(
        dst: &mut String,
        raw: Option<&str>,
        label: &str,
    ) -> Result<(), String> {
        if let Some(raw) = raw {
            let value = raw.trim();
            if !value.is_empty() {
                if parse_hotkey(value).is_none() {
                    return Err(format!(
                        "{label}热键不受支持：{value}（支持字母、数字、F1-F24 及 Ctrl/Alt/Shift/Win 组合）"
                    ));
                }
                *dst = value.to_string();
            }
        }
        Ok(())
    }

    fn restore_hotkeys(current: &settings::Settings, changed: bool) {
        if changed {
            if let Err(error) =
                crate::platform::hotkey::reload(crate::build_hotkey_specs(current))
            {
                log::error!("恢复原热键失败: {error}");
            }
        }
    }

    let tray_needs_update = patch.hotkey_screenshot.is_some() || patch.screenshot_enabled.is_some()
        || patch.monitor_enabled.is_some();
    let autostart_changed = patch.boot_start_enabled.is_some();

    let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let crate::AppState { settings: current, history, sync_status: _ } = &mut *guard;
    let mut next = current.clone();
    if let Some(options) = patch.capture_options {
        if options.output_max_edge > 32768 {
            return Err("截图输出长边不能超过 32768 像素".into());
        }
        next.capture_options = options;
    }
    if let Some(engine) = patch.ocr_engine {
        crate::ocr_engines::validate_selection(&engine)?;
        next.ocr_engine = engine;
    }

    // 快捷键先校验并尝试注册；任一项不受支持、冲突或注册失败时保留旧设置与旧注册。
    apply_hotkey_setting(&mut next.hotkey, patch.hotkey.as_deref(), "呼出剪贴板")?;
    apply_hotkey_setting(&mut next.hotkey_settings, patch.hotkey_settings.as_deref(), "打开设置")?;
    apply_hotkey_setting(&mut next.hotkey_open_url, patch.hotkey_open_url.as_deref(), "打开复制的链接")?;
    apply_hotkey_setting(&mut next.hotkey_topmost, patch.hotkey_topmost.as_deref(), "置顶开关")?;
    apply_hotkey_setting(&mut next.hotkey_screenshot, patch.hotkey_screenshot.as_deref(), "截图")?;
    apply_hotkey_setting(&mut next.hotkey_screenshot_screen, patch.hotkey_screenshot_screen.as_deref(), "截取光标所在屏幕")?;
    apply_hotkey_setting(&mut next.hotkey_screenshot_window, patch.hotkey_screenshot_window.as_deref(), "截取活动窗口")?;
    apply_hotkey_setting(&mut next.hotkey_pin, patch.hotkey_pin.as_deref(), "剪贴板贴图")?;
    apply_hotkey_setting(&mut next.hotkey_annotation, patch.hotkey_annotation.as_deref(), "全局批注")?;
    if let Some(enabled) = patch.screenshot_enabled {
        next.screenshot_enabled = enabled;
    }
    let hotkeys_changed = current.screenshot_enabled != next.screenshot_enabled
        || current.hotkey != next.hotkey
        || current.hotkey_settings != next.hotkey_settings
        || current.hotkey_open_url != next.hotkey_open_url
        || current.hotkey_topmost != next.hotkey_topmost
        || current.hotkey_screenshot != next.hotkey_screenshot
        || current.hotkey_screenshot_screen != next.hotkey_screenshot_screen
        || current.hotkey_screenshot_window != next.hotkey_screenshot_window
        || current.hotkey_pin != next.hotkey_pin
        || current.hotkey_annotation != next.hotkey_annotation;
    if hotkeys_changed {
        crate::platform::hotkey::reload(crate::build_hotkey_specs(&next))?;
    }

    if let Some(v) = patch.server_url {
        let url = v.trim().trim_end_matches('/');
        if crate::sync::route::canonical(url) != crate::sync::route::canonical(&current.server_url) {
            next.auth_token.clear();
            next.is_paired = false;
        }
        next.server_url = url.to_string();
    }
    if let Some(v) = patch.device_name {
        let v = v.trim().to_string();
        if !v.is_empty() {
            next.device_name = v;
        }
    }
    if let Some(v) = patch.theme_mode {
        if ["light", "dark", "system"].contains(&v.as_str()) {
            next.theme_mode = v;
        }
    }
    if let Some(v) = patch.icon_library {
        if ["lucide", "tabler", "phosphor", "remix"].contains(&v.as_str()) {
            next.icon_library = v;
        }
    }
    if let Some(v) = patch.screenshot_save_dir {
        next.screenshot_save_dir = v.trim().to_string();
    }
    if let Some(v) = patch.monitor_enabled {
        next.monitor_enabled = v;
    }
    if let Some(v) = patch.app_filter_enabled {
        next.app_filter_enabled = v;
    }
    if let Some(v) = patch.remote_clipboard_isolation {
        next.remote_clipboard_isolation = v;
    }
    if let Some(v) = patch.uu_follow_startup {
        next.uu_follow_startup = v;
    }
    if let Some(v) = patch.custom_filtered_processes {
        // 去空白、去重(忽略大小写),与旧版一致
        let mut out: Vec<String> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for x in v {
            let t = x.trim().to_string();
            if t.is_empty() {
                continue;
            }
            let lower = t.to_lowercase();
            if !seen.contains(&lower) {
                seen.push(lower);
                out.push(t);
            }
        }
        next.custom_filtered_processes = out;
    }
    if let Some(v) = patch.auto_paste {
        next.auto_paste = v;
    }
    if let Some(v) = patch.notify_enabled {
        next.notify_enabled = v;
    }
    if let Some(v) = patch.copy_direct_enabled {
        next.copy_direct_enabled = v;
    }
    if let Some(v) = patch.smart_color_enabled {
        next.smart_color_enabled = v;
    }
    if let Some(v) = patch.smart_path_enabled {
        next.smart_path_enabled = v;
    }
    if let Some(v) = patch.smart_deep_link_enabled {
        next.smart_deep_link_enabled = v;
    }
    if let Some(v) = patch.smart_netdisk_enabled {
        next.smart_netdisk_enabled = v;
    }
    if let Some(v) = patch.smart_url_enabled {
        next.smart_url_enabled = v;
    }
    if let Some(actions) = patch.entry_quick_actions {
        next.entry_quick_actions = settings::normalize_entry_quick_actions(actions);
    }
    let mut max_history_to_apply = None;
    if let Some(v) = patch.max_history {
        if v > 0 {
            next.max_history = v;
            max_history_to_apply = Some(v);
        }
    }
    if let Some(v) = patch.remember_scroll_position {
        next.remember_scroll_position = v;
    }
    if let Some(v) = patch.rich_text_enabled {
        next.rich_text_enabled = v;
    }
    if let Some(v) = patch.window_position_mode {
        if ["cursor", "center"].contains(&v.as_str()) {
            next.window_position_mode = v;
        }
    }
    let mut retention_days_to_apply = None;
    if let Some(v) = patch.retention_days {
        if v >= 0 {
            next.retention_days = v;
            retention_days_to_apply = Some(v);
        }
    }
    if let Some(v) = patch.paste_key {
        if ["CtrlV", "ShiftInsert"].contains(&v.as_str()) {
            next.paste_key = v;
        }
    }
    let mut storage_dir_to_apply = None;
    if let Some(v) = patch.storage_dir {
        let trimmed = v.trim().to_string();
        if trimmed != next.storage_dir {
            next.storage_dir = trimmed.clone();
            storage_dir_to_apply = Some(trimmed);
        }
    }
    if let Some(v) = patch.boot_start_enabled {
        if let Err(error) = crate::platform::autostart::apply(v) {
            restore_hotkeys(current, hotkeys_changed);
            return Err(error);
        }
        next.boot_start_enabled = v;
    }
    if let Some(v) = patch.start_minimized {
        next.start_minimized = v;
    }
    if let Some(v) = patch.close_to_tray {
        next.close_to_tray = v;
    }
    if let Some(v) = patch.auto_check_update {
        next.auto_check_update = v;
    }
    if let Some(v) = patch.auto_install_update {
        next.auto_install_update = v;
    }
    if let Some(v) = patch.update_source {
        if ["github", "direct"].contains(&v.as_str()) {
            next.update_source = v;
        }
    }

    let reconnect = current.server_url != next.server_url || storage_dir_to_apply.is_some();
    if reconnect {
        let result = match storage_dir_to_apply {
            Some(dir) => history.reopen_for_server(&settings::resolve_storage_dir(&dir), &next.server_url),
            None => history.bind_server(&next.server_url),
        };
        if let Err(error) = result {
            if autostart_changed {
                if let Err(restore_error) =
                    crate::platform::autostart::apply(current.boot_start_enabled)
                {
                    log::error!("恢复开机自启设置失败: {restore_error}");
                }
            }
            restore_hotkeys(current, hotkeys_changed);
            return Err(format!("切换同步服务器或储存目录失败: {error}"));
        }
    }

    if let Some(v) = max_history_to_apply {
        history.set_max_entries(v);
    }
    if let Some(v) = retention_days_to_apply {
        if v > 0 {
            if let Err(e) = history.prune_older_than(v) {
                log::warn!("按保留天数清理历史失败: {e}");
            }
        }
    }

    let update_changed = current.auto_check_update != next.auto_check_update
        || current.auto_install_update != next.auto_install_update;
    let auto_download = next.auto_check_update;
    *current = next;
    if reconnect {
        crate::sync::engine::notify_settings_changed();
    }
    settings::save_settings(current);
    crate::platform::hotkey::set_excluded_apps(&current.capture_options.excluded_apps);
    // The tray reads the current preferences; release AppState before rebuilding it.
    drop(guard);
    if update_changed {
        crate::update::preferences_changed(auto_download);
    }
    if reconnect {
        let _ = app.emit("history-refresh", ());
    }
    if tray_needs_update {
        crate::update_tray_menu(&app);
    }
    // 广播给所有窗口(主题等即时生效)
    let _ = app.emit("settings-changed", ());
    Ok(())
}

// ---- OCR 引擎 ----

#[tauri::command]
pub fn ocr_engines_list() -> Result<Vec<crate::ocr_engines::EngineInfo>, String> {
    crate::ocr_engines::list()
}

#[tauri::command]
pub async fn ocr_engine_download(app: AppHandle, engine_id: String) -> Result<(), String> {
    crate::ocr_engines::download(app, engine_id).await
}

#[tauri::command]
pub fn ocr_engine_cancel_download(engine_id: String) -> Result<(), String> {
    crate::ocr_engines::cancel_download(&engine_id)
}

#[tauri::command]
pub fn ocr_engine_download_state() -> Option<crate::ocr_engines::DownloadProgress> {
    crate::ocr_engines::download_state()
}

#[tauri::command]
pub async fn ocr_engine_remove(
    state: State<'_, SharedState>,
    engine_id: String,
) -> Result<(), String> {
    let shared = state.inner().clone();
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        // Serialize removal with selection so the saved engine always remains installed.
        let guard = shared.lock().unwrap_or_else(|p| p.into_inner());
        if guard.settings.ocr_engine == engine_id {
            return Err("请先选择其他 OCR 引擎，再删除当前引擎".to_string());
        }
        crate::ocr_engines::remove(&engine_id)
    })
    .await
    .map_err(|error| format!("删除 OCR 引擎任务失败: {error}"))?
}

// ---- 数据管理 / 关于 ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStats {
    pub count: i64,
    pub starred_count: i64,
    /// history.db 文件大小(字节,不含 WAL)
    pub db_size_bytes: u64,
}

#[tauri::command]
pub fn history_stats(state: State<SharedState>) -> Result<HistoryStats, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let db_size = std::fs::metadata(guard.history.db_path())
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(HistoryStats {
        count: guard.history.count(),
        starred_count: guard.history.count_starred(),
        db_size_bytes: db_size,
    })
}

/// 打开目录或使用默认浏览器打开网页链接。
#[tauri::command]
pub async fn open_in_explorer(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if reqwest::Url::parse(path.trim())
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        {
            return crate::platform::shell::open_url(&path);
        }
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("打开失败: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("打开任务失败: {e}"))?
}

/// 系统文件夹选择对话框(模态到指定窗口;返回所选目录,取消返回 None)。
#[tauri::command]
pub fn pick_folder(_app: AppHandle) -> Result<Option<String>, String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{FileOpenDialog, IFileOpenDialog, FOS_PICKFOLDERS, SIGDN_FILESYSPATH};
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    // 父窗口:前台窗口(设置窗口),否则无主
    let hwnd: HWND = unsafe { GetForegroundWindow() };

    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("创建对话框失败: {e}"))?;
        let _ = dialog.SetOptions(FOS_PICKFOLDERS);
        let _ = dialog.SetTitle(w!("选择数据目录"));
        if dialog.Show(hwnd).is_err() {
            return Ok(None); // 用户取消
        }
        let item = dialog.GetResult().map_err(|e| format!("获取结果失败: {e}"))?;
        let path_pwstr = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|e| format!("获取路径失败: {e}"))?;
        let mut len = 0usize;
        while *path_pwstr.0.add(len) != 0 {
            len += 1;
        }
        let path = String::from_utf16_lossy(std::slice::from_raw_parts(path_pwstr.0, len));
        CoTaskMemFree(Some(path_pwstr.0 as *const _));
        let _ = PCWSTR::null();
        Ok(Some(path))
    }
}

/// 通用多选文件对话框。`filter` 为 (显示名, 通配符);None 表示仅“所有文件”。
fn open_paths_dialog(
    title: &str,
    filter: Option<(&str, &str)>,
) -> Result<Vec<String>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, Common::COMDLG_FILTERSPEC, FOS_ALLOWMULTISELECT,
        FOS_FILEMUSTEXIST, FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let hwnd: HWND = unsafe { GetForegroundWindow() };
    let title_w: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let name_owned = filter.map(|(name, _)| wide(name));
    let spec_owned = filter.map(|(_, spec)| wide(spec));
    let all_name = wide("所有文件");
    let all_spec = wide("*.*");

    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("创建对话框失败: {e}"))?;
        let _ = dialog.SetOptions(FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST | FOS_PATHMUSTEXIST);
        let _ = dialog.SetTitle(PCWSTR(title_w.as_ptr()));

        let mut filters: Vec<COMDLG_FILTERSPEC> = Vec::new();
        if let (Some(n), Some(s)) = (name_owned.as_ref(), spec_owned.as_ref()) {
            filters.push(COMDLG_FILTERSPEC {
                pszName: PCWSTR(n.as_ptr()),
                pszSpec: PCWSTR(s.as_ptr()),
            });
        }
        filters.push(COMDLG_FILTERSPEC {
            pszName: PCWSTR(all_name.as_ptr()),
            pszSpec: PCWSTR(all_spec.as_ptr()),
        });
        let _ = dialog.SetFileTypes(&filters);

        if dialog.Show(hwnd).is_err() {
            return Ok(Vec::new()); // 用户取消
        }
        let results = dialog.GetResults().map_err(|e| format!("获取结果失败: {e}"))?;
        let count = results.GetCount().unwrap_or(0);
        let mut paths = Vec::with_capacity(count as usize);
        for i in 0..count {
            let Ok(item) = results.GetItemAt(i) else { continue };
            let Ok(path_pwstr) = item.GetDisplayName(SIGDN_FILESYSPATH) else { continue };
            let mut len = 0usize;
            while *path_pwstr.0.add(len) != 0 {
                len += 1;
            }
            paths.push(String::from_utf16_lossy(std::slice::from_raw_parts(
                path_pwstr.0,
                len,
            )));
            CoTaskMemFree(Some(path_pwstr.0 as *const _));
        }
        let _ = PCWSTR::null();
        Ok(paths)
    }
}

/// 选择图片文件(可多选),返回绝对路径列表;用户取消返回空列表。
#[tauri::command]
pub fn pick_images(_app: AppHandle) -> Result<Vec<String>, String> {
    open_paths_dialog(
        "选择图片",
        Some((
            "图片文件",
            "*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp;*.ico;*.tif;*.tiff;*.svg",
        )),
    )
}

/// 选择任意文件(二进制互传),返回绝对路径列表。
#[tauri::command]
pub fn pick_files(_app: AppHandle) -> Result<Vec<String>, String> {
    open_paths_dialog("选择要发送的文件", None)
}

/// 活跃用户进程候选(可见窗口进程,排除系统进程),供过滤进程下拉。
#[tauri::command]
pub async fn list_user_processes() -> Result<Vec<crate::platform::processes::ProcessEntry>, String> {
    // 枚举进程也会读取 Shell 图标，避免占用窗口线程。
    tauri::async_runtime::spawn_blocking(crate::platform::processes::list_user_processes)
        .await
        .map_err(|error| error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub os: String,
}

#[tauri::command]
pub fn app_info() -> Result<AppInfo, String> {
    Ok(AppInfo {
        version: crate::VERSION.to_string(),
        os: format!("Windows {} 位", std::env::consts::ARCH.to_uppercase()),
    })
}

// ---- 更新检查 / 设备列表缓存 ----

/// 设备列表项(读本地缓存 devices_cache.json,SWR 首屏直出;实时列表待 Phase 3)。
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DeviceInfoDto {
    #[serde(alias = "Id")]
    pub id: String,
    #[serde(alias = "Name")]
    pub name: Option<String>,
    #[serde(alias = "Platform")]
    pub platform: Option<String>,
    #[serde(alias = "Ip")]
    pub ip: Option<String>,
    #[serde(alias = "TransferPort")]
    pub transfer_port: Option<u16>,
    #[serde(alias = "Version")]
    pub version: Option<String>,
    #[serde(alias = "Online")]
    pub online: bool,
    /// ISO-8601 字符串(C# System.Text.Json 序列化 DateTime 的格式)
    #[serde(alias = "LastSeenAt")]
    pub last_seen_at: Option<String>,
    #[serde(alias = "IsCurrent")]
    pub is_current: bool,
}

impl Default for DeviceInfoDto {
    fn default() -> Self {
        DeviceInfoDto {
            id: String::new(),
            name: None,
            platform: None,
            ip: None,
            transfer_port: None,
            version: None,
            online: false,
            last_seen_at: None,
            is_current: false,
        }
    }
}

#[tauri::command]
pub fn devices_cached(state: State<SharedState>) -> Result<Vec<DeviceInfoDto>, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let path = settings::devices_cache_file_path(&settings::resolve_storage_dir(
        &guard.settings.storage_dir,
    ));
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Ok(Vec::new()), // 无缓存文件 = 空列表
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    match serde_json::from_str::<Vec<DeviceInfoDto>>(&text) {
        Ok(mut list) => {
            // 本地兜底判定"本机":服务端 IsCurrent 字段不可靠,
            // 用 settings 里的本机 device_id 对比强制标记
            let self_id = guard.settings.device_id.clone();
            for d in list.iter_mut() {
                if !d.id.is_empty() && d.id == self_id {
                    d.is_current = true;
                }
            }
            Ok(list)
        }
        Err(e) => {
            log::warn!("devices_cache.json 解析失败: {e}");
            Ok(Vec::new())
        }
    }
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<crate::update::UpdateCheckResult, String> {
    Ok(crate::update::check_for_app(&app).await)
}

#[tauri::command]
pub fn update_check_state() -> Option<crate::update::UpdateCheckResult> {
    crate::update::cached_result()
}

#[tauri::command]
pub async fn download_update(app: tauri::AppHandle, version: String) -> Result<(), String> {
    crate::update::download_installer(&app, &version, false).await
}

/// 查询当前下载状态(前端挂载时恢复进度用)。
#[tauri::command]
pub fn update_download_state() -> Option<crate::update::DownloadProgress> {
    crate::update::download_state()
}

/// 取消进行中的下载(半成品 .part 文件会被清理)。
#[tauri::command]
pub fn cancel_update_download() {
    crate::update::cancel_download();
}

/// 启动已下载的安装包。
#[tauri::command]
pub async fn run_update_installer(app: tauri::AppHandle, version: String) -> Result<(), String> {
    crate::update::run_installer(&app, &version, false)
}

/// 显示并聚焦设置窗口(Rust 侧实现,避免前端 window API 的权限/时序问题)。
/// 按当前主题设置原生标题栏颜色,逻辑统一在 lib.rs::show_settings_window。
#[tauri::command]
pub fn open_settings(app: AppHandle) -> Result<(), String> {
    crate::show_settings_window(&app);
    Ok(())
}

// ---- Phase 2:剪贴板写入 / 粘贴回注 / 窗口控制 ----

/// 把历史条目写回系统剪贴板(复制)。返回 Err 时旧版行为是托盘通知,不重试。
fn payload_from_item(item: &HistoryItem, rich_text: bool) -> Result<crate::platform::writer::WritePayload, String> {
    match item.entry_type.as_str() {
        "File" => {
            let paths: Vec<String> = item.files().iter().map(|f| f.path.clone()).collect();
            if paths.is_empty() {
                return Err("文件条目无路径".into());
            }
            Ok(crate::platform::writer::WritePayload::Files(paths))
        }
        "Image" => {
            let path = item.image_path.as_deref().ok_or("图片缓存缺失")?;
            let png = std::fs::read(path).map_err(|e| format!("图片缓存读取失败: {e}"))?;
            Ok(crate::platform::writer::WritePayload::Image { png })
        }
        _ => {
            let text = item.text.clone().ok_or("文本为空")?;
            Ok(crate::platform::writer::WritePayload::Text {
                text,
                html: item.html.clone().filter(|_| rich_text),
            })
        }
    }
}

/// 复制历史条目到剪贴板(右键菜单"复制")。
#[tauri::command]
pub async fn copy_item(state: State<'_, SharedState>, id: i64) -> Result<(), String> {
    let state = state.inner().clone();
    let item = ready_item(&state, id).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let rich_text = state.lock().unwrap_or_else(|p| p.into_inner()).settings.rich_text_enabled;
        crate::platform::writer::submit_history(payload_from_item(&item, rich_text)?, 3000)
    }).await.map_err(|e| e.to_string())?
}

/// 按内容哈希读取最新本地条目,供"粘贴到目标"兜底使用。
fn item_by_id(state: &Arc<Mutex<AppState>>, id: i64) -> Result<HistoryItem, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    guard.history.find_by_id(id).map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在".to_string())
}

/// 粘贴到目标应用:写剪贴板 → 隐藏弹窗 → 焦点回落 → SendInput Ctrl+V。
/// 目标在热键呼出弹窗的瞬间已记录(见 lib.rs toggle_main)。
#[tauri::command]
pub async fn paste_item(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    id: i64,
    plain_text: Option<bool>,
) -> Result<(), String> {
    let target = crate::PASTE_TARGET
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
        .ok_or("没有记录的粘贴目标(请通过热键呼出弹窗)")?;
    if !unsafe { crate::platform::paste::target_alive(&target) } {
        return Err("目标窗口已关闭".into());
    }

    // 写剪贴板(专用线程执行阻塞调用;超时兜底)
    let state2 = state.inner().clone();
    let item = ready_item(&state2, id).await?;
    let paste = tauri::async_runtime::spawn_blocking(move || {
        let rich_text = !plain_text.unwrap_or(false)
            && state2.lock().unwrap_or_else(|p| p.into_inner()).settings.rich_text_enabled;
        crate::platform::paste::prepare(payload_from_item(&item, rich_text)?)
    }).await.map_err(|e| e.to_string())??;

    // 隐藏弹窗让焦点自然回落(置顶模式下保持可见,不强制切前台)
    let keep_visible = crate::pinned();
    if !keep_visible {
        crate::hide_main(&app);
    }

    // 注入(按设置选择 Ctrl+V / Shift+Insert;修饰键先抬起)
    let paste_key = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.settings.paste_key.clone()
    };
    crate::platform::paste::inject(&target, keep_visible, &paste_key, paste)
}

/// 图钉开关(前端按钮);置顶由 Ctrl+Alt+T 或本命令设置。
#[tauri::command]
pub fn set_pinned(app: tauri::AppHandle, pinned: bool) -> Result<(), String> {
    crate::set_pinned(pinned, &app);
    Ok(())
}

/// 失焦自动隐藏(前端 onFocusChanged 且未置顶时调用)。
#[tauri::command]
pub fn hide_main(app: tauri::AppHandle) -> Result<(), String> {
    crate::hide_main(&app);
    Ok(())
}

/// 托盘/前端通用:按当前状态切换弹窗显隐。
#[tauri::command]
pub fn toggle_main(app: tauri::AppHandle) -> Result<(), String> {
    crate::toggle_main(&app);
    Ok(())
}

// ---- Phase 3:同步/配对命令(设置页同步分区使用) ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStateDto {
    pub pending_uploads: i64,
    pub failed_uploads: i64,
    /// not_configured / connecting / connected / reconnecting / disconnected / offline
    pub status: String,
    pub is_paired: bool,
    pub server_url: String,
    pub device_name: String,
    pub device_id: String,
}

#[tauri::command]
pub fn sync_get_state(state: State<SharedState>) -> Result<SyncStateDto, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let status = guard
        .sync_status
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let s = &guard.settings;
    let (pending_uploads, failed_uploads) = guard.history.upload_counts().map_err(|e| e.to_string())?;
    Ok(SyncStateDto {
        pending_uploads,
        failed_uploads,
        status,
        is_paired: s.is_paired,
        server_url: s.server_url.clone(),
        device_name: s.device_name.clone(),
        device_id: s.device_id.clone(),
    })
}

/// 生成一次性配对码(设置页"去配对")。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCodeDto {
    pub code: String,
    /// ISO-8601 UTC
    pub expires_at: Option<String>,
    /// 服务端给的扫码直连 payload(空则前端用 {server}/index?pairCode=code 兜底)
    pub qr_payload: Option<String>,
}

#[tauri::command]
pub async fn sync_pair_create(state: State<'_, SharedState>) -> Result<PairingCodeDto, String> {
    let (server_url, device_id, device_name, token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.device_name.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    let r = crate::sync::api::create_pairing_code(&server_url, &device_id, &device_name, &token)
        .await
        .map_err(|e| e.to_string())?;
    Ok(PairingCodeDto {
        code: r.code,
        expires_at: r.expires_at,
        qr_payload: r.qr_payload,
    })
}

#[tauri::command]
pub async fn sync_pair_revoke(state: State<'_, SharedState>, code: String) -> Result<(), String> {
    let (server_url, device_id, token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    crate::sync::api::revoke_pairing_code(&server_url, &code, &device_id, &token)
        .await
        .map_err(|e| e.to_string())
}

/// 服务器授权或配对成功后保存设备令牌。
#[tauri::command]
pub async fn sync_pair_confirm(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    code: String,
    authorization_code: Option<String>,
) -> Result<(), String> {
    let (server_url, device_id, device_name, current_token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.device_name.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    let (token, _status, _user) = crate::sync::api::pair(
        &server_url, &code, &device_id, &device_name, authorization_code.as_deref().unwrap_or(""), &current_token,
    )
    .await
    .map_err(|e| e.to_string())?;
    if token.trim().is_empty() {
        return Err("服务器未返回设备令牌".into());
    }
    {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.settings.server_url != server_url || guard.settings.device_id != device_id
            || guard.settings.auth_token != current_token {
            return Err("服务器或设备已变更，请重新授权".into());
        }
        guard.settings.auth_token = token;
        guard.settings.is_paired = true;
        crate::sync::engine::notify_settings_changed();
        crate::settings::save_settings(&guard.settings);
    }
    let _ = app.emit("settings-changed", ());
    Ok(())
}

/// 连接测试(设置页服务器地址旁)。
#[tauri::command]
pub async fn sync_test_connection(state: State<'_, SharedState>) -> Result<(bool, String), String> {
    let server_url = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.settings.server_url.clone()
    };
    crate::sync::api::test_connection(&server_url)
        .await
        .map_err(|e| e.to_string())
}

/// 发送文本给指定设备(即时互传;空目标 = 广播)。
/// 本地同时落一条手动条目(origin=2),与旧版 TransferChat 行为一致。
#[tauri::command]
pub async fn sync_send_text(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    text: String,
    target_device_ids: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("内容为空".into());
    }
    let (server_url, token, device_id, device_name, targets) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.auth_token.clone(),
            guard.settings.device_id.clone(),
            guard.settings.device_name.clone(),
            target_device_ids.unwrap_or_default(),
        )
    };
    let entry = crate::sync::api::send_to_devices(
        &server_url, &token, &text, &device_id, &device_name, &targets,
    )
    .await
    .map_err(|e| e.to_string())?;

    // 本地落库:origin=2(本端主动同步),与旧版一致
    let now = crate::history::now_ticks();
    let hash = crate::clipboard::hash::hash_text(&text, None);
    let item = crate::history::HistoryItem {
        id: 0,
        server_id: entry.as_ref().map(|e| e.id),
        entry_type: crate::history::TYPE_TEXT.into(),
        text: Some(text.clone()),
        html: None,
        image_path: None,
        image_ref: None,
        file_paths_json: None,
        content_hash: Some(hash.clone()),
        device_id: device_id.clone(),
        device_name: Some(device_name.clone()),
        source_app_name: Some("即时互传".into()),
        source_app_path: None,
        source_app_icon: None,
        created_at_ticks: now,
        origin: crate::history::ORIGIN_MANUAL,
        starred: false,
        remark: None,
        oversized: false,
    };
    {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.settings.server_url != server_url || guard.settings.auth_token != token {
            return Err("同步服务器已切换".into());
        }
        // 手动互传条目绝不去重(旧版铁律):否则相同内容会合并到旧条目上,
        // 对话流丢消息,且 touch_by_hash 会把旧条目的 origin/device 改写。
        guard.history.insert(&item).map_err(|e| e.to_string())?;
    }
    if let Some(updated) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.history.find_by_hash(&hash).ok().flatten()
    } {
        let _ = app.emit("clipboard-changed", crate::commands::to_dto(updated));
    }
    Ok(serde_json::json!(entry))
}

// ---- Phase 4:智能直达 / 互传聊天 ----

/// 检测文本的智能动作(toast 卡片渲染;本地路径/文件存在性必须由后端判定)。
#[tauri::command]
pub async fn smart_detect(
    state: State<'_, SharedState>,
    text: String,
    for_toast: Option<bool>,
) -> Result<Option<crate::smart::SmartAction>, String> {
    let toggles = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        let s = &guard.settings;
        crate::smart::SmartToggles {
            color: s.smart_color_enabled,
            path: s.smart_path_enabled,
            deep_link: s.smart_deep_link_enabled,
            netdisk: s.smart_netdisk_enabled,
            url: s.smart_url_enabled,
        }
    };
    let for_toast = for_toast.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || crate::smart::detect(&text, toggles, for_toast))
        .await
        .map_err(|error| format!("智能识别任务失败: {error}"))
}

/// 返回受支持网盘及本机客户端安装状态(设置页调用)。
#[tauri::command]
pub async fn get_netdisk_clients() -> Result<Vec<crate::smart::NetdiskProviderStatus>, String> {
    tauri::async_runtime::spawn_blocking(|| crate::smart::netdisk_provider_statuses(true))
        .await
        .map_err(|error| format!("网盘客户端检测任务失败: {error}"))
}

/// 执行直达卡片动作(命令与「打开链接」热键共用)。
pub fn exec_spec(action: crate::smart::SmartActionSpec) -> Result<(), String> {
    match action.kind.as_str() {
        "open_url" => crate::platform::shell::open_url(&action.arg),
        "open_netdisk" => crate::smart::execute_netdisk(&action.arg),
        "open_path" => {
            std::process::Command::new("explorer")
                .arg(&action.arg)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        "locate_path" => {
            // 资源管理器选中该文件:/select, 需反斜杠路径(经 explorer 参数传递,无需手动加引号)
            let arg = action.arg.replace('/', "\\");
            std::process::Command::new("explorer")
                .arg(format!("/select,{arg}"))
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        "open_file" => {
            std::process::Command::new("explorer")
                .arg(&action.arg)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        "open_terminal" => {
            // 优先 Windows Terminal,回退 PowerShell
            if std::process::Command::new("wt.exe")
                .arg("-d")
                .arg(&action.arg)
                .spawn()
                .is_err()
            {
                std::process::Command::new("powershell.exe")
                    .arg("-NoExit")
                    .arg("-Command")
                    .arg(format!("Set-Location -LiteralPath '{}'", action.arg))
                    .spawn()
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "copy_text" => crate::platform::writer::submit_history(
            crate::platform::writer::WritePayload::Text { text: action.arg, html: None },
            3000,
        ),
        _ => Err(format!("未知动作: {}", action.kind)),
    }
}

#[tauri::command]
pub async fn smart_exec(action: serde_json::Value) -> Result<(), String> {
    let action: crate::smart::SmartActionSpec = serde_json::from_value(action)
        .map_err(|e| format!("动作参数无效: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || exec_spec(action))
        .await
        .map_err(|e| format!("智能操作任务失败: {e}"))?
}

/// 互传聊天消息:本端发送(origin=2)与远端手动推送(origin=1)合并,新→旧。
/// 返回带 `isFromSelf` 判定的 DTO(前端据此决定气泡左右,不再自行推断 origin)。
#[tauri::command]
pub fn chat_query(state: State<SharedState>, limit: Option<i64>) -> Result<Vec<ChatMessageDto>, String> {
    let limit = limit.unwrap_or(200);
    let self_id = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.settings.device_id.clone()
    };
    // 直接在库内筛选聊天消息,避免被普通剪贴板记录挤出查询窗口。
    let rows = with_history(&state, |h| h.query_chat(limit.max(50)))?;
    let mut items: Vec<ChatMessageDto> = rows
        .into_iter()
        .filter(|r| is_chat_message(r))
        .take(limit as usize)
        .map(|r| {
            // 发送方判定以设备 ID 为准:device_id 就是指这条消息的发送设备。
            // 本机发出的互传消息(含服务端回显)device_id=本机 → 右侧;
            // 手机发来的 device_id=手机 → 左侧。设备 ID 缺失时才回退到 origin。
            let is_from_self = if !r.device_id.trim().is_empty() && !self_id.trim().is_empty() {
                r.device_id.eq_ignore_ascii_case(&self_id)
            } else {
                r.origin != crate::history::ORIGIN_REMOTE
            };
            ChatMessageDto {
                id: r.id,
                text: r.text.clone().unwrap_or_default(),
                entry_type: r.entry_type.clone(),
                image_path: r.image_path.clone(),
                origin: r.origin,
                is_manual: r.is_manual(),
                device_name: Some(if r.device_name.as_deref().unwrap_or("").is_empty() {
                    if is_from_self { "本机".into() } else { "远端设备".into() }
                } else {
                    r.device_name.clone().unwrap_or_default()
                }),
                created_at: r.created_at_millis(),
                is_from_self,
            }
        })
        .collect();
    // 聊天场景按「旧 → 新」返回:先取最新 N 条(DESC),再翻转为正序,
    // 前端渲染时新消息自然落在底部。
    items.reverse();
    Ok(items)
}

/// 是否属于互传聊天流。
///
/// 与旧版 WinUI `TransferChatViewModel` 一致:只展示 `IsManual` 的条目。
/// 普通剪贴板同步(origin=1 且无互传标记)属于剪贴板历史,不进入聊天流。
fn is_chat_message(item: &HistoryItem) -> bool {
    // 只认主动互传(origin=2 或 isManual 来源标记)。普通剪贴板同步
    // (origin=1 且无 isManual)属于剪贴板历史,不能混进聊天会话。
    (item.is_manual() || item.origin == crate::history::ORIGIN_MANUAL)
        && ((item.entry_type == "Text"
            && item.text.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false))
            || (item.entry_type == "Image" && (item.image_path.is_some() || item.image_ref.is_some())))
}

/// 互传消息视图模型(只含聊天气泡需要的字段 + 明确的发送方判定)。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageDto {
    pub id: i64,
    pub text: String,
    /// Text | Image
    pub entry_type: String,
    pub image_path: Option<String>,
    pub origin: i32,
    pub is_manual: bool,
    pub device_name: Option<String>,
    pub created_at: i64,
    /// 是否本机发出(前端据此决定气泡左右)
    pub is_from_self: bool,
}

/// 上传文件给指定设备(互传;文件不进剪贴板历史,铁律)。
fn transfer_progress_reporter(
    app: AppHandle,
    transfer_id: String,
) -> impl FnMut(u64, u64) + Send + 'static {
    let mut last_sent = 0u64;
    let mut last_emit = std::time::Instant::now();
    let started_at = last_emit;
    move |sent, total| {
        if transfer_id.is_empty() {
            return;
        }
        let boundary = sent == 0 || sent >= total;
        let throttled = !boundary
            && sent.saturating_sub(last_sent) < 512 * 1024
            && last_emit.elapsed() < std::time::Duration::from_millis(80);
        if throttled {
            return;
        }
        let percent = if total == 0 {
            100
        } else {
            sent.saturating_mul(100).checked_div(total).unwrap_or(100).min(100)
        };
        let elapsed = started_at.elapsed();
        let bytes_per_second = if elapsed.as_secs_f64() > 0.0 {
            (sent as f64 / elapsed.as_secs_f64()) as u64
        } else {
            0
        };
        let _ = app.emit(
            "transfer-progress",
            serde_json::json!({
                "transferId": &transfer_id,
                "sentBytes": sent,
                "totalBytes": total,
                "percent": percent,
                "bytesPerSecond": bytes_per_second,
                "direction": "send",
                "status": "running",
            }),
        );
        last_sent = sent;
        last_emit = std::time::Instant::now();
    }
}

#[tauri::command]
pub fn sync_pending_file_offers() -> Result<Vec<crate::sync::api::FileOffer>, String> {
    Ok(crate::sync::engine::pending_file_offers())
}

#[tauri::command]
pub async fn sync_respond_file_offer(
    app: AppHandle,
    state: State<'_, SharedState>,
    offer: serde_json::Value,
    accept: bool,
) -> Result<(), String> {
    let offer: crate::sync::api::FileOffer = serde_json::from_value(offer)
        .map_err(|error| format!("文件 offer 无效: {error}"))?;
    let (server_url, token, device_id) = {
        let guard = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.auth_token.clone(),
            guard.settings.device_id.clone(),
        )
    };
    if accept && !crate::sync::local_transfer::validate_offer(&offer) {
        return Err("文件 offer 无效，无法启动接收".into());
    }
    if let Err(error) = crate::sync::api::respond_file_offer(
        &server_url,
        &token,
        &device_id,
        &offer.offer_id,
        accept,
    )
    .await
    {
        return Err(error.to_string());
    }
    crate::sync::engine::remove_pending_file_offer(&offer.offer_id);
    if accept {
        if offer.uses_relay_transport() {
            crate::sync::local_transfer::start_relay_receive(
                app,
                state.inner().clone(),
                server_url,
                token,
                device_id,
                offer,
            );
        } else {
            crate::sync::local_transfer::register_offer(offer);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sync_cancel_file_transfer(
    state: State<'_, SharedState>,
    transfer_id: String,
) -> Result<(), String> {
    let transfer_id = transfer_id.trim().to_string();
    if transfer_id.is_empty() {
        return Err("传输 ID 为空".into());
    }
    let info = crate::sync::engine::cancel_transfer(&transfer_id);
    let Some(info) = info else {
        return Ok(());
    };
    let (server_url, token, device_id) = {
        let guard = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.auth_token.clone(),
            guard.settings.device_id.clone(),
        )
    };
    crate::sync::api::cancel_file_offer(
        &server_url,
        &token,
        &device_id,
        &info.offer_id,
        info.target_device_id.as_deref(),
    )
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn sync_send_file(
    app: AppHandle,
    state: State<'_, SharedState>,
    file_path: String,
    target_device_ids: Option<Vec<String>>,
    transfer_id: Option<String>,
    inline_file_base64: Option<String>,
    inline_file_name: Option<String>,
) -> Result<serde_json::Value, String> {
    // None 表示调用方尚未明确选择目标；只有显式空数组才表示“所有设备”广播。
    let targets = target_device_ids
        .ok_or_else(|| "请先选择接收设备或“所有设备”".to_string())?;
    let (server_url, token, device_id, device_name) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.auth_token.clone(),
            guard.settings.device_id.clone(),
            guard.settings.device_name.clone(),
        )
    };
    let inline_temp = if let Some(encoded) = inline_file_base64 {
        use base64::Engine as _;
        const MAX_INLINE_BYTES: usize = 10 * 1024 * 1024;
        let payload = encoded.split_once(',').map(|(_, value)| value).unwrap_or(&encoded);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(payload.trim())
            .map_err(|e| format!("粘贴图片解码失败: {e}"))?;
        if bytes.is_empty() {
            return Err("粘贴图片内容为空".into());
        }
        if bytes.len() > MAX_INLINE_BYTES {
            return Err("粘贴图片超过 10MB 上限".into());
        }
        let name = inline_file_name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("clipboard-image.png");
        Some(
            crate::sync::api::TempTransferFile::create(name, &bytes)
                .map_err(|e| e.to_string())?,
        )
    } else {
        if file_path.trim().is_empty() {
            return Err("文件路径为空".into());
        }
        None
    };
    let upload_path = inline_temp
        .as_ref()
        .map(|temp| temp.path().to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.clone());
    let progress_transfer_id = transfer_id.clone().unwrap_or_default();
    let file_name = std::path::Path::new(&upload_path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| upload_path.clone());
    let (size, sha256) = crate::sync::api::file_sha256(&upload_path)
        .await
        .map_err(|e| e.to_string())?;
    let transfer_control = crate::sync::engine::begin_transfer(&progress_transfer_id);

    // 文件本体默认通过服务器 relay 流式传输，不依赖设备 IP 或本地监听端口。
    let mut relay_record: Option<serde_json::Value> = None;
    let mut relay_sent_ids: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let devices = crate::sync::api::get_devices(&server_url, &device_id, &token)
        .await
        .unwrap_or_default();
    let candidate_ids: Vec<String> = if targets.is_empty() {
        devices
            .iter()
            .filter(|device| {
                !device.is_current
                    && !device.id.eq_ignore_ascii_case(&device_id)
                    && device.online
            })
            .map(|device| device.id.clone())
            .collect()
    } else {
        targets
            .iter()
            .filter(|id| {
                devices
                    .iter()
                    .any(|device| device.id.eq_ignore_ascii_case(id) && device.online)
            })
            .cloned()
            .collect()
    };
    if !candidate_ids.is_empty() {
        let file_id = uuid::Uuid::new_v4().simple().to_string();
        let mut responses = crate::sync::engine::register_file_offer_waiter(&file_id);
        match crate::sync::api::create_file_offer(
            &server_url,
            &token,
            &device_id,
            &device_name,
            &file_id,
            &file_name,
            size,
            &sha256,
            &candidate_ids,
            None,
        )
        .await
        {
            Ok(response) => {
                crate::sync::engine::set_transfer_offer(
                    &progress_transfer_id,
                    &response.offer.offer_id,
                    None,
                );
                let relay_file_id = if response.offer.file_id.trim().is_empty() {
                    file_id.clone()
                } else {
                    response.offer.file_id.clone()
                };
                // offer 创建后等待目标接受，随后由目标与本机在服务器上配对 relay 流。
                let deadline = response
                    .offer
                    .expires_at
                    .as_deref()
                    .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                    .map(|value| {
                        let now = chrono::Utc::now();
                        let seconds = (value.with_timezone(&chrono::Utc) - now).num_seconds();
                        tokio::time::Instant::now()
                            + std::time::Duration::from_secs(seconds.max(1) as u64)
                    })
                    .unwrap_or_else(|| {
                        tokio::time::Instant::now() + std::time::Duration::from_secs(65)
                    });
                let expected: std::collections::HashSet<String> = candidate_ids
                    .iter()
                    .map(|id| id.to_ascii_lowercase())
                    .collect();
                let mut resolved = std::collections::HashSet::new();
                let mut sent_any = false;
                while resolved.len() < expected.len() {
                    let remaining =
                        deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let signal = tokio::select! {
                        _ = transfer_control.wait_cancelled() => {
                            let _ = crate::sync::api::cancel_file_offer(
                                &server_url,
                                &token,
                                &device_id,
                                &response.offer.offer_id,
                                None,
                            ).await;
                            crate::sync::engine::end_transfer(&progress_transfer_id);
                            return Err("传输已取消".into());
                        }
                        result = tokio::time::timeout(remaining, responses.recv()) => match result {
                            Ok(Some(signal)) => signal,
                            _ => break,
                        },
                    };
                    let target_id = signal.device_id.to_ascii_lowercase();
                    if !expected.contains(&target_id) || !resolved.insert(target_id.clone()) {
                        continue;
                    }
                    if !signal.action.eq_ignore_ascii_case("accepted") {
                        continue;
                    }
                    let Some(target_id) =
                        candidate_ids.iter().find(|id| id.eq_ignore_ascii_case(&target_id))
                    else {
                        continue;
                    };
                    let progress = transfer_progress_reporter(
                        app.clone(),
                        progress_transfer_id.clone(),
                    );
                    match crate::sync::api::send_file_to_peer(
                        &server_url,
                        &token,
                        &device_id,
                        &response.offer.offer_id,
                        target_id,
                        &relay_file_id,
                        &upload_path,
                        size,
                        &sha256,
                        progress,
                        transfer_control.clone(),
                    )
                    .await
                    {
                        Ok(()) => {
                            relay_sent_ids.insert(target_id.to_ascii_lowercase());
                            sent_any = true;
                        }
                        Err(error) => {
                            log::warn!("服务器中继传输目标 {target_id} 失败: {error}");
                        }
                    }
                }
                crate::sync::engine::unregister_file_offer_waiter(&file_id);
                if !sent_any {
                    crate::sync::engine::end_transfer(&progress_transfer_id);
                    return Err("没有目标设备接受并完成文件传输".into());
                }
                if !relay_sent_ids.is_empty() {
                    let record = crate::sync::api::FileTransferInfo {
                        file_id: relay_file_id,
                        file_name: file_name.clone(),
                        size: i64::try_from(size).unwrap_or(i64::MAX),
                        content_hash: sha256.clone(),
                        device_id: device_id.clone(),
                        device_name: Some(device_name.clone()),
                        created_at: Some(
                            chrono::Utc::now().to_rfc3339_opts(
                                chrono::SecondsFormat::Millis,
                                true,
                            ),
                        ),
                        download_url: if inline_temp.is_none() {
                            upload_path.clone()
                        } else {
                            String::new()
                        },
                        offer_id: String::new(),
                    };
                    let value = serde_json::to_value(&record).map_err(|e| e.to_string())?;
                    state
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .history
                        .cache_transfer_file(&record.file_id, &value)
                        .map_err(|e| e.to_string())?;
                    let _ = app.emit("file-transferred", &value);
                    relay_record = Some(value);
                }
            }
            Err(error) => {
                crate::sync::engine::unregister_file_offer_waiter(&file_id);
                crate::sync::engine::end_transfer(&progress_transfer_id);
                return Err(format!("创建文件中继传输请求失败: {error}"));
            }
        }
    }

    if relay_record.is_none() {
        let reason = if targets.is_empty() {
            "没有可用的在线设备"
        } else {
            "目标设备当前不在线，文件未发送"
        };
        crate::sync::engine::end_transfer(&progress_transfer_id);
        return Err(reason.into());
    }
    drop(inline_temp);
    crate::sync::engine::end_transfer(&progress_transfer_id);
    relay_record.ok_or_else(|| "文件发送失败".to_string())
}

#[tauri::command]
pub fn transfer_files_query(state: State<SharedState>) -> Result<Vec<serde_json::Value>, String> {
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    let mut files = guard.history.query_transfer_files().map_err(|e| e.to_string())?;
    for file in &mut files {
        let mine = file["deviceId"].as_str().filter(|id| !id.is_empty())
            .map(|id| id.eq_ignore_ascii_case(&guard.settings.device_id)).unwrap_or(false);
        file["isFromSelf"] = mine.into();
    }
    Ok(files)
}

/// 隐藏 toast 窗口并清空当前卡片主操作(前端倒计时结束调用)。
#[tauri::command]
pub fn hide_toast(app: tauri::AppHandle, revision: u64) -> Result<(), String> {
    use tauri::Manager;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let dismissed = crate::LAST_SMART_ACTION.lock().unwrap_or_else(|p| p.into_inner())
            .take_if(|(current, _)| *current == revision).is_some();
        if dismissed {
            if let Some(window) = handle.get_webview_window("toast") { let _ = window.hide(); }
        }
    }).map_err(|error| error.to_string())
}

/// 将本地接收的互传文件通过系统保存对话框写入用户选择的路径。
#[tauri::command]
pub async fn download_transfer_file(
    state: State<'_, SharedState>,
    file_id: String,
    file_name: String,
) -> Result<String, String> {
    let _active = crate::sync::engine::FileDownload::begin();
    let local_path = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.history.query_transfer_files().ok().and_then(|items| {
            items.into_iter().find(|item| item.get("fileId").and_then(|v| v.as_str()) == Some(file_id.as_str()))
                .and_then(|item| item.get("downloadUrl").and_then(|v| v.as_str()).map(str::to_string))
        })
    };
    let safe_name = file_name.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    let destination = choose_transfer_save_path(&safe_name)?
        .ok_or_else(|| "已取消保存".to_string())?;
    if let Some(path) = local_path.filter(|path| std::path::Path::new(path).is_file()) {
        if std::path::Path::new(&path) != destination {
            std::fs::copy(path, &destination).map_err(|e| format!("写入失败: {e}"))?;
        }
        persist_transfer_path(&state, &file_id, &destination)?;
        return Ok(destination.to_string_lossy().into_owned());
    }
    let (server_url, device_id, token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    let bytes = crate::sync::api::download_file(&server_url, &device_id, &token, &file_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "文件在服务端已丢失(410)".to_string())?;

    std::fs::write(&destination, &bytes).map_err(|e| format!("写入失败: {e}"))?;
    persist_transfer_path(&state, &file_id, &destination)?;
    Ok(destination.to_string_lossy().into_owned())
}

fn persist_transfer_path(
    state: &State<SharedState>,
    file_id: &str,
    destination: &std::path::Path,
) -> Result<(), String> {
    let guard = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(mut record) = guard
        .history
        .query_transfer_files()
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|item| item.get("fileId").and_then(|value| value.as_str()) == Some(file_id))
    else {
        return Ok(());
    };
    record["downloadUrl"] = destination.to_string_lossy().into_owned().into();
    guard
        .history
        .cache_transfer_file(file_id, &record)
        .map_err(|error| error.to_string())
}

fn choose_transfer_save_path(file_name: &str) -> Result<Option<std::path::PathBuf>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{FileSaveDialog, IFileSaveDialog, SIGDN_FILESYSPATH};

    let hwnd: HWND = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("创建保存对话框失败: {e}"))?;
        let _ = dialog.SetTitle(windows::core::w!("保存互传文件"));
        let name: Vec<u16> = file_name.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = dialog.SetFileName(PCWSTR(name.as_ptr()));
        if dialog.Show(hwnd).is_err() {
            return Ok(None);
        }
        let item = dialog.GetResult().map_err(|e| format!("获取保存路径失败: {e}"))?;
        let path_pwstr = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|e| format!("获取保存路径失败: {e}"))?;
        let mut len = 0usize;
        while *path_pwstr.0.add(len) != 0 {
            len += 1;
        }
        let path = String::from_utf16_lossy(std::slice::from_raw_parts(path_pwstr.0, len));
        CoTaskMemFree(Some(path_pwstr.0 as *const _));
        Ok(Some(std::path::PathBuf::from(path)))
    }
}

/// 移除设备(设备列表行内操作;操作后刷新缓存并广播)。
#[tauri::command]
pub async fn sync_remove_device(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    target_device_id: String,
) -> Result<(), String> {
    let (server_url, device_id, token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    crate::sync::api::remove_device(&server_url, &device_id, &token, &target_device_id)
        .await
        .map_err(|e| e.to_string())?;
    crate::sync::engine::refresh_devices(&app, &state.inner().clone()).await;
    Ok(())
}

/// 重命名设备(设备列表行内操作;操作后刷新缓存并广播)。
#[tauri::command]
pub async fn sync_rename_device(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
    target_device_id: String,
    new_name: String,
) -> Result<(), String> {
    let new_name = new_name.trim().to_string();
    if new_name.is_empty() {
        return Err("设备名称不能为空".into());
    }
    let (server_url, device_id, token) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.server_url.clone(),
            guard.settings.device_id.clone(),
            guard.settings.auth_token.clone(),
        )
    };
    crate::sync::api::rename_device(&server_url, &device_id, &token, &target_device_id, &new_name)
        .await
        .map_err(|e| e.to_string())?;
    crate::sync::engine::refresh_devices(&app, &state.inner().clone()).await;
    Ok(())
}

/// 手动从服务端拉取设备列表(覆盖本地缓存;设置页打开时调用)。
#[tauri::command]
pub async fn sync_devices_refresh(
    app: tauri::AppHandle,
    state: State<'_, SharedState>,
) -> Result<(), String> {
    crate::sync::engine::refresh_devices(&app, state.inner()).await;
    Ok(())
}

// ==================== 截图 ====================

/// 截图选区参数(显示器本地逻辑坐标,CSS 像素)。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 裁剪 + 应用调整 + 合成标注层 + 圆角,返回 RGBA 图。
fn screenshot_crop(
    monitor_id: u32,
    rect: &ScreenshotRect,
    annotation_png: Option<&[u8]>,
    adjustments: Option<&crate::screenshot::Adjustments>,
    corner_radius: u32,
) -> Result<(image::RgbaImage, Option<String>), String> {
    let sess = crate::screenshot::session_frames_public();
    let frame = sess
        .into_iter()
        .find(|f| f.monitor_id == monitor_id)
        .ok_or_else(|| format!("未找到显示器 {monitor_id} 的冻结帧"))?;
    let phys = crate::screenshot::physical_crop_rect(&frame, rect.x, rect.y, rect.width, rect.height);
    if phys.2 == 0 || phys.3 == 0 {
        return Err("选区为空".into());
    }
    let mut img = crate::screenshot::crop_rgba(&frame, phys).ok_or("裁剪失败")?;
    if let Some(adj) = adjustments {
        crate::screenshot::apply_adjustments(&mut img, adj);
    }
    crate::screenshot::composite_annotation(&mut img, annotation_png, frame.scale_factor)?;
    let phys_radius = (corner_radius as f64 * frame.scale_factor).round() as u32;
    crate::screenshot::apply_corner_radius(&mut img, phys_radius);
    Ok((img, frame.source_path))
}

#[tauri::command]
pub async fn window_at_point(
    window: tauri::WebviewWindow, x: i32, y: i32, revision: u64, detailed: bool,
) -> Option<Vec<[i32; 4]>> {
    let overlay = window.hwnd().ok()?.0 as isize;
    crate::screenshot::element_probe::path_at(x, y, overlay, revision, detailed).await
}

/// overlay 预加载冻结帧完成回报(握手,全部就绪后统一显示)。
#[tauri::command]
pub fn screenshot_overlay_ready(revision: u64, monitor_id: u32) {
    crate::screenshot::overlay_ready(revision, monitor_id);
}

/// 前端覆盖窗启动时拉取未消费的截图会话载荷(补救首次创建窗口错过的事件)。
#[tauri::command]
pub fn screenshot_pending_start(monitor_id: u32) -> Option<crate::screenshot::CaptureStartPayload> {
    crate::screenshot::pending_start_payload(monitor_id)
}

/// 取消截图会话(Esc / ✗)。
#[tauri::command]
pub fn screenshot_cancel(app: AppHandle) -> Result<(), String> {
    crate::screenshot::cancel(&app);
    Ok(())
}

/// 选区确认 → 复制到剪贴板(经写入线程;历史由 capture 管线自动入库)。
#[tauri::command]
pub async fn screenshot_copy(
    app: AppHandle,
    monitor_id: u32,
    rect: ScreenshotRect,
    annotation_png: Option<String>,
    adjustments: Option<crate::screenshot::Adjustments>,
    corner_radius: Option<u32>,
) -> Result<(), String> {
    let started = std::time::Instant::now();
    let limit = crate::capture_options(&app).output_max_edge;
    tauri::async_runtime::spawn_blocking(move || {
        let radius = corner_radius.unwrap_or(0);
        if annotation_png.as_deref().is_none_or(str::is_empty) && adjustments.is_none() && radius == 0 {
            if let Some((frame, png)) = crate::screenshot::unedited_full_frame(
                monitor_id, rect.x, rect.y, rect.width, rect.height, limit,
            ) {
                let dib = crate::platform::writer::rgba_to_dib(&frame.rgba, frame.width, frame.height)?;
                return crate::platform::writer::submit(crate::platform::writer::WritePayload::Screenshot {
                    png: png.as_ref().clone(), dib: Some(dib), source_path: frame.source_path,
                }, 5000);
            }
        }
        let ann = annotation_png
            .as_deref()
            .and_then(|s| {
                if s.is_empty() {
                    None
                } else {
                    Some(decode_data_url(s))
                }
            })
            .transpose()?;
        let (img, source_path) = screenshot_crop(
            monitor_id,
            &rect,
            ann.as_deref(),
            adjustments.as_ref(),
            radius,
        )?;
        crate::screenshot::copy_image(img, source_path, limit)
    })
    .await
    .map_err(|error| error.to_string())??;
    log::info!("[截图计时] 确认到写入剪贴板: {:?}", started.elapsed());
    crate::screenshot::cancel(&app);
    Ok(())
}

/// 选区确认 → OCR 原始截图底图(不包含标注与调整)。
#[tauri::command]
pub async fn screenshot_ocr(
    state: State<'_, SharedState>,
    monitor_id: u32,
    rect: ScreenshotRect,
    engine: Option<String>,
) -> Result<crate::clipboard_tools::OcrResult, String> {
    let engine = match engine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(override_engine) => {
            crate::ocr_engines::validate_selection(override_engine)?;
            override_engine.to_string()
        }
        None => state.lock().unwrap_or_else(|p| p.into_inner()).settings.ocr_engine.clone(),
    };
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        let (img, _) = screenshot_crop(monitor_id, &rect, None, None, 0)?;
        let png = crate::screenshot::encode_png(&img)?;
        crate::clipboard_tools::ocr_png(&engine, &png)
            .map_err(|error| format!("截图 OCR 失败: {error}"))
    })
    .await
    .map_err(|error| format!("截图 OCR 任务执行失败: {error}"))?
}

#[tauri::command]
pub async fn screenshot_formula(
    monitor_id: u32,
    rect: ScreenshotRect,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (img, _) = screenshot_crop(monitor_id, &rect, None, None, 0)?;
        crate::ocr_engines::recognize_formula(&img)
    })
    .await
    .map_err(|error| format!("公式识别任务执行失败: {error}"))?
}

/// 选区确认 → 另存为 PNG(系统保存对话框,记忆最近目录)。
#[tauri::command]
pub fn screenshot_save(
    app: AppHandle,
    state: State<'_, SharedState>,
    monitor_id: u32,
    rect: ScreenshotRect,
    annotation_png: Option<String>,
    adjustments: Option<crate::screenshot::Adjustments>,
    corner_radius: Option<u32>,
) -> Result<Option<String>, String> {
    let ann = annotation_png.as_deref().and_then(|s| {
        if s.is_empty() { None } else { Some(decode_data_url(s)) }
    }).transpose()?;
    let (img, _) = screenshot_crop(
        monitor_id,
        &rect,
        ann.as_deref(),
        adjustments.as_ref(),
        corner_radius.unwrap_or(0),
    )?;
    let (last_dir, limit) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (guard.settings.screenshot_save_dir.clone(), guard.settings.capture_options.output_max_edge)
    };
    let Some(path) = save_png_dialog("NexClip", &last_dir)? else {
        return Ok(None); // 用户取消
    };
    let output = crate::screenshot::output_image(img, limit);
    let png = crate::screenshot::encode_png(&output)?;
    std::fs::write(&path, png).map_err(|e| format!("保存失败: {e}"))?;
    // 记忆所选目录
    if let Some(dir) = std::path::Path::new(&path).parent() {
        let dir = dir.to_string_lossy().into_owned();
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.settings.screenshot_save_dir = dir.clone();
        let _ = settings::save_settings(&guard.settings);
    }
    crate::screenshot::cancel(&app);
    Ok(Some(path))
}

/// 选区确认后由用户滚动页面，再按截图热键才复制。
#[tauri::command]
pub fn scroll_capture_start(
    app: AppHandle,
    revision: u64,
    monitor_id: u32,
    rect: ScreenshotRect,
) -> Result<(), String> {
    let sess = crate::screenshot::session_frames_public();
    let frame = sess
        .into_iter()
        .find(|f| f.monitor_id == monitor_id)
        .ok_or("未找到冻结帧")?;
    let phys = crate::screenshot::physical_crop_rect(&frame, rect.x, rect.y, rect.width, rect.height);
    if phys.2 == 0 || phys.3 == 0 {
        return Err("选区为空".into());
    }
    crate::screenshot::scroll::start(app, revision, frame, phys)
}

/// 活屏快捷截图(热键也能触发;命令供前端/未来托盘用)。
#[tauri::command]
pub fn screenshot_quick_screen(app: AppHandle) -> Result<(), String> {
    crate::screenshot::quick_capture_screen(&app);
    Ok(())
}

/// 活动窗口快捷截图。
#[tauri::command]
pub fn screenshot_quick_window(app: AppHandle) -> Result<(), String> {
    crate::screenshot::quick_capture_window(&app);
    Ok(())
}

/// 选区确认 → 贴图:裁剪存缓存,创建置顶无边框窗口。
/// 注意:async 命令,避免同步命令在 IPC 线程里阻塞(创建窗口需主线程,同步会卡住整个 webview)。
#[tauri::command]
pub async fn screenshot_pin(
    app: AppHandle,
    monitor_id: u32,
    rect: ScreenshotRect,
    annotation_png: Option<String>,
) -> Result<(), String> {
    log::info!("贴图开始: monitor={monitor_id} rect={:?}", (rect.x, rect.y, rect.width, rect.height));
    let ann = annotation_png.as_deref().and_then(|s| {
        if s.is_empty() { None } else { Some(decode_data_url(s)) }
    }).transpose()?;

    // 截图选区 → 虚拟桌面物理坐标(贴图窗口按此定位,与截取区域精确重合)
    let screen_pos = {
        let sess = crate::screenshot::session_frames_public();
        sess.iter()
            .find(|f| f.monitor_id == monitor_id)
            .map(|f| {
                let phys = crate::screenshot::physical_crop_rect(f, rect.x, rect.y, rect.width, rect.height);
                (f.x + phys.0 as i32, f.y + phys.1 as i32)
            })
            .unwrap_or((0, 0))
    };

    // 裁剪 + 编码 + 写盘:CPU/IO 密集,放到阻塞线程池
    let pin_id = uuid::Uuid::new_v4().simple().to_string();
    let pin_id_task = pin_id.clone();
    let (width, height, source_path) = tauri::async_runtime::spawn_blocking(move || {
        let (img, source_path) = screenshot_crop(monitor_id, &rect, ann.as_deref(), None, 0)?;
        let path = crate::screenshot::pin_path(&pin_id_task);
        let png = crate::screenshot::encode_png(&img)?;
        std::fs::write(&path, png).map_err(|e| format!("贴图缓存写入失败: {e}"))?;
        log::info!("贴图缓存已写入: {} ({}x{})", path.display(), img.width(), img.height());
        Ok::<_, String>((img.width(), img.height(), source_path))
    })
    .await
    .map_err(|e| format!("贴图任务失败: {e}"))??;

    // 先结束截图会话(恢复覆盖窗/键盘钩子),再创建贴图窗口
    crate::screenshot::cancel(&app);

    set_pin_source(&pin_id, source_path, crate::capture_options(&app).output_max_edge);
    let result = spawn_pin_windows(&app, &pin_id, screen_pos, width, height);
    if result.is_err() {
        forget_pin_tools(&pin_id);
    }
    result
}

fn pin_outer_position_for_inner_origin(
    target_inner_position: tauri::PhysicalPosition<i32>,
    outer_position: tauri::PhysicalPosition<i32>,
    inner_position: tauri::PhysicalPosition<i32>,
) -> tauri::PhysicalPosition<i32> {
    let correction_x = target_inner_position.x.saturating_sub(inner_position.x);
    let correction_y = target_inner_position.y.saturating_sub(inner_position.y);
    tauri::PhysicalPosition::new(
        outer_position.x.saturating_add(correction_x),
        outer_position.y.saturating_add(correction_y),
    )
}

/// 创建贴图窗口 + 工具条(截图贴图与「剪贴板图片贴图」共用)。
/// 窗口创建必须在主线程:通过 run_on_main_thread 投递,避免阻塞 IPC。
fn spawn_pin_windows(
    app: &AppHandle,
    pin_id: &str,
    screen_pos: (i32, i32),
    px_w: u32,
    px_h: u32,
) -> Result<(), String> {
    use tauri::Manager;
    let label = format!("pin-{pin_id}");
    let tools_label = format!("pin-tools-{pin_id}");
    // 工具条使用独立透明窗口，常规态竖排靠在图片右侧，编辑态扩展为横栏。
    const TOOLS_W: f64 = 160.0; // 44px 可见竖条 + 116px 透明区给 tooltip
    let tools_x = screen_pos.0 as f64 + px_w as f64;
    let tools_y = screen_pos.1 as f64;
    let pin_id_main = pin_id.to_string();

    // 窗口创建必须在主线程:通过 run_on_main_thread 投递,避免阻塞 IPC
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let app_main = app.clone();
    let label_main = label.clone();
    let tools_label_main = tools_label.clone();
    let prepared = (px_w, px_h);
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            let pin = tauri::WebviewWindowBuilder::new(
                &app_main,
                &label_main,
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("NexClip 贴图")
            .disable_drag_drop_handler()
            .decorations(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .shadow(true)
            .transparent(true)
            .visible(false)
            .position(0.0, 0.0)
            .inner_size(1.0, 1.0)
            .build()
            .map_err(|e| format!("创建贴图窗口失败: {e}"))?;
            disable_pin_window_rounding(&pin);
            let target_inner_position = tauri::PhysicalPosition::new(screen_pos.0, screen_pos.1);
            pin.set_position(target_inner_position)
                .map_err(|error| format!("设置贴图位置失败: {error}"))?;
            pin.set_size(tauri::PhysicalSize::new(prepared.0, prepared.1))
                .map_err(|error| format!("设置贴图尺寸失败: {error}"))?;
            let outer_position = pin
                .outer_position()
                .map_err(|error| format!("读取贴图窗口位置失败: {error}"))?;
            let inner_position = pin
                .inner_position()
                .map_err(|error| format!("读取贴图内容位置失败: {error}"))?;
            let aligned_outer_position = pin_outer_position_for_inner_origin(
                target_inner_position,
                outer_position,
                inner_position,
            );
            pin.set_position(aligned_outer_position)
                .map_err(|error| format!("校准贴图内容位置失败: {error}"))?;
            pin.show()
                .map_err(|error| format!("显示贴图窗口失败: {error}"))?;
            let _ = pin.set_focus();

            // 工具条窗口(独立,44px 可见竖栏)
            tauri::WebviewWindowBuilder::new(
                &app_main,
                &tools_label_main,
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("NexClip 贴图工具")
            .decorations(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .shadow(false)
            .transparent(true)
            .visible(false)
            .focused(false)
            .position(tools_x, tools_y)
            .inner_size(TOOLS_W, 256.0)
            .build()
            .map(|win| {
                if let Some(pin) = app_main.get_webview_window(&label_main) {
                    position_pin_tools(&pin, &win, false, false);
                }
            })
            .map_err(|e| format!("创建贴图工具条失败: {e}"))?;
            Ok(())
        })();
        if let Err(e) = &result {
            log::error!("{e}");
        } else {
            log::info!("贴图窗口已创建: {label_main} @ {:?} (工具条 {tools_label_main})", screen_pos);
        }
        let _ = tx.send(result);
    })
    .map_err(|e| format!("投递主线程失败: {e}"))?;

    // 等待主线程完成(上限 5s,防线程被杀导致永久挂起)
    let result = rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|_| "贴图窗口创建超时".to_string())?;
    let _ = pin_id_main;
    result
}

/// 把剪贴板里的图片贴到屏幕(快捷键 F3 / 托盘入口)。
///
/// 与截图贴图走同一套贴图窗口;区别只是图像来源是剪贴板。
/// 贴图位置:光标所在显示器的工作区居中(不遮挡光标附近内容)。
#[tauri::command]
pub async fn pin_from_clipboard(app: AppHandle) -> Result<(), String> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    // 读剪贴板图片(PNG 优先,回落 CF_DIB → PNG)。读取在阻塞线程里做。
    let clipboard = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let read = unsafe { crate::platform::monitor::read_clipboard() };
        match read {
            Ok(content) => Ok(content),
            Err(()) => Err("剪贴板被占用,读取失败".into()),
        }
    })
    .await
    .map_err(|e| format!("读取剪贴板任务失败: {e}"))??;

    let (text, _, _, png) = clipboard;
    let Some(png) = png.filter(|png| !png.is_empty()) else {
        let text = text.filter(|text| !text.trim().is_empty())
            .ok_or_else(|| "剪贴板里没有可贴出的文本或图片".to_string())?;
        return create_text_pin(&app, text);
    };

    // 决定贴图位置:光标所在显示器工作区居中,尺寸按图片原尺寸(超大时缩到 80%)
    let (origin, px_w, px_h) = {
        let cursor = unsafe {
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            pt
        };
        let (wa, dpi_scale) = unsafe {
            let hmon = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut info).as_bool() {
                // dpi 用工作区物理宽 / 逻辑宽近似不可得,这里直接用系统 DPI 缩放
                (info.rcWork, 1.0f64)
            } else {
                (
                    windows::Win32::Foundation::RECT { left: 0, top: 0, right: 1920, bottom: 1080 },
                    1.0f64,
                )
            }
        };

        let img = image::load_from_memory(&png).map_err(|e| format!("图片解码失败: {e}"))?;
        let (iw, ih) = (img.width() as f64, img.height() as f64);

        let work_w = (wa.right - wa.left) as f64;
        let work_h = (wa.bottom - wa.top) as f64;
        // 最大占工作区 80%,等比缩放
        let max_w = work_w * 0.8;
        let max_h = work_h * 0.8;
        let scale = (max_w / iw).min(max_h / ih).min(1.0);
        let px_w = (iw * scale).round().max(1.0) as u32;
        let px_h = (ih * scale).round().max(1.0) as u32;

        let x = wa.left + ((work_w - px_w as f64) / 2.0).round() as i32;
        let y = wa.top + ((work_h - px_h as f64) / 2.0).round() as i32;
        let _ = dpi_scale;
        ((x, y), px_w, px_h)
    };

    // 写缓存文件(贴图窗口按文件加载)
    let pin_id = uuid::Uuid::new_v4().simple().to_string();
    let pin_id_task = pin_id.clone();
    let png_task = png.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let path = crate::screenshot::pin_path(&pin_id_task);
        std::fs::write(&path, &png_task).map_err(|e| format!("贴图缓存写入失败: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("写贴图缓存失败: {e}"))??;

    log::info!("剪贴板贴图: {}x{} @ {:?}", px_w, px_h, origin);
    spawn_pin_windows(&app, &pin_id, origin, px_w, px_h)
}

fn create_text_pin(app: &AppHandle, text: String) -> Result<(), String> {
    let (width, height) = text_pin_dimensions(&text);
    let pin_id = uuid::Uuid::new_v4().simple().to_string();
    std::fs::write(crate::screenshot::pin_text_path(&pin_id), &text)
        .map_err(|error| format!("保存文本贴图失败: {error}"))?;
    let (origin, px_w, px_h) = center_pin_on_cursor_monitor(width, height);
    log::info!("剪贴板文本贴图: {} 字符 @ {:?}", text.chars().count(), origin);
    spawn_pin_windows(app, &pin_id, origin, px_w, px_h)
}

#[tauri::command]
pub async fn pin_history_item(
    app: AppHandle,
    state: State<'_, SharedState>,
    id: i64,
) -> Result<(), String> {
    let state = state.inner().clone();
    let item = ready_item(&state, id).await?;
    match item.entry_type.as_str() {
        "Text" => create_text_pin(
            &app,
            item.text.filter(|text| !text.trim().is_empty())
                .ok_or_else(|| "文本条目为空".to_string())?,
        ),
        "Image" => {
            let bytes = if let Some(path) = item.image_path.as_deref().filter(|path| std::path::Path::new(path).is_file()) {
                tauri::async_runtime::spawn_blocking({
                    let path = path.to_string();
                    move || std::fs::read(path).map_err(|error| format!("图片读取失败: {error}"))
                })
                .await
                .map_err(|error| error.to_string())??
            } else {
                return Err("图片缓存缺失".into());
            };
            create_image_pin(&app, bytes)
        }
        _ => Err("此条目类型不能贴图".into()),
    }
}

fn create_image_pin(app: &AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    let image = image::load_from_memory(&bytes).map_err(|error| format!("图片解码失败: {error}"))?;
    let image = image.into_rgba8();
    let png = crate::screenshot::encode_png(&image)?;
    let pin_id = uuid::Uuid::new_v4().simple().to_string();
    std::fs::write(crate::screenshot::pin_path(&pin_id), png)
        .map_err(|error| format!("图片贴图缓存写入失败: {error}"))?;
    let (origin, px_w, px_h) = center_pin_on_cursor_monitor(image.width(), image.height());
    spawn_pin_windows(app, &pin_id, origin, px_w, px_h)
}

fn text_pin_dimensions(text: &str) -> (u32, u32) {
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut current_units = 0usize;
    let mut max_units = 0usize;
    for paragraph in text.lines() {
        if paragraph.is_empty() {
            lines.push(String::new());
            continue;
        }
        for character in paragraph.chars() {
            let units = if character.is_ascii() { 1 } else { 2 };
            if current_units + units > 54 && !current.is_empty() {
                max_units = max_units.max(current_units);
                lines.push(std::mem::take(&mut current));
                current_units = 0;
            }
            current.push(character);
            current_units += units;
        }
        max_units = max_units.max(current_units);
        lines.push(std::mem::take(&mut current));
        current_units = 0;
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    let width = ((max_units.max(8) as u32) * 12 + 40).clamp(180, 688);
    let height = ((lines.len() as u32) * 30 + 36).clamp(66, 768);
    (width, height)
}

fn center_pin_on_cursor_monitor(width: u32, height: u32) -> ((i32, i32), u32, u32) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let cursor = unsafe {
        let mut point = POINT::default();
        let _ = GetCursorPos(&mut point);
        point
    };
    let work_area = unsafe {
        let monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(monitor, &mut info).as_bool() {
            info.rcWork
        } else {
            windows::Win32::Foundation::RECT { left: 0, top: 0, right: 1920, bottom: 1080 }
        }
    };
    let work_w = (work_area.right - work_area.left).max(1) as f64;
    let work_h = (work_area.bottom - work_area.top).max(1) as f64;
    let scale = ((work_w * 0.8) / width.max(1) as f64)
        .min((work_h * 0.8) / height.max(1) as f64)
        .min(1.0);
    let px_w = (width as f64 * scale).round().max(1.0) as u32;
    let px_h = (height as f64 * scale).round().max(1.0) as u32;
    let x = work_area.left + (work_area.right - work_area.left - px_w as i32) / 2;
    let y = work_area.top + (work_area.bottom - work_area.top - px_h as i32) / 2;
    ((x, y), px_w, px_h)
}

/// 原子替换贴图缓存 PNG：先写同目录临时文件，再替换目标文件。
fn replace_pin_file_atomically(
    target: &std::path::Path,
    png: &[u8],
) -> Result<(), String> {
    use std::io::Write as _;

    let dir = target
        .parent()
        .ok_or_else(|| "贴图缓存目录不存在".to_string())?;
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("pin.png");
    let temp = dir.join(format!(
        ".{file_name}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));

    let result = (|| -> Result<(), String> {
        let mut file = std::fs::File::create(&temp)
            .map_err(|e| format!("贴图缓存写入失败: {e}"))?;
        file.write_all(png)
            .map_err(|e| format!("贴图缓存写入失败: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("贴图缓存写入失败: {e}"))?;
        drop(file);
        std::fs::rename(&temp, target)
            .map_err(|e| format!("贴图缓存替换失败: {e}"))
    })();

    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// 将替换图像等比适配到贴图当前占用的屏幕尺寸内。
fn fit_pin_size(
    bounds: tauri::PhysicalSize<u32>,
    image_w: u32,
    image_h: u32,
) -> tauri::PhysicalSize<u32> {
    if bounds.width == 0 || bounds.height == 0 || image_w == 0 || image_h == 0 {
        return tauri::PhysicalSize::new(image_w.max(1), image_h.max(1));
    }
    let scale = (bounds.width as f64 / image_w as f64)
        .min(bounds.height as f64 / image_h as f64);
    let width = ((image_w as f64 * scale).round() as u32).clamp(1, bounds.width);
    let height = ((image_h as f64 * scale).round() as u32).clamp(1, bounds.height);
    tauri::PhysicalSize::new(width, height)
}

/// 解码并原子替换贴图内容，随后清理旧标注、适配窗口并刷新贴图与工具条。
async fn replace_pin_from_decoded<F>(
    app: AppHandle,
    pin_id: String,
    decode: F,
) -> Result<(), String>
where
    F: FnOnce() -> Result<image::RgbaImage, String> + Send + 'static,
{
    use tauri::Manager;

    let label = format!("pin-{pin_id}");
    let pin = app
        .get_webview_window(&label)
        .ok_or_else(|| "贴图窗口不存在".to_string())?;
    let current_bounds = pin
        .inner_size()
        .map_err(|error| format!("读取贴图尺寸失败: {error}"))?;

    let target = crate::screenshot::pin_path(&pin_id);
    let text_path = crate::screenshot::pin_text_path(&pin_id);
    let ann_path = crate::screenshot::pin_annotation_path(&pin_id);
    let json_path = crate::screenshot::pin_annotation_json_path(&pin_id);

    let (image_w, image_h) =
        tauri::async_runtime::spawn_blocking(move || -> Result<(u32, u32), String> {
            let image = decode()?;
            let (image_w, image_h) = (image.width(), image.height());
            if image_w == 0 || image_h == 0 {
                return Err("图片尺寸无效".into());
            }
            let png = crate::screenshot::encode_png(&image)?;
            replace_pin_file_atomically(&target, &png)?;
            let _ = std::fs::remove_file(&text_path);
            for sidecar in [&ann_path, &json_path] {
                match std::fs::remove_file(sidecar) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        log::warn!("清理旧贴图标注失败({}): {error}", sidecar.display());
                    }
                }
            }
            Ok((image_w, image_h))
        })
        .await
        .map_err(|error| format!("替换贴图任务失败: {error}"))??;

    set_pin_source(&pin_id, None, 0);
    let new_size = fit_pin_size(current_bounds, image_w, image_h);
    pin.set_size(new_size)
        .map_err(|error| format!("调整贴图窗口尺寸失败: {error}"))?;
    sync_pin_tools(&app, &pin_id);
    let _ = pin.emit("pin:refresh", ());
    log::info!(
        "贴图已替换: {pin_id} ({}x{} -> {}x{})",
        image_w,
        image_h,
        new_size.width,
        new_size.height
    );
    Ok(())
}

fn transform_pin_image(
    image: &image::RgbaImage, action: &str, region: Option<[f64; 4]>,
) -> Result<image::RgbaImage, String> {
    use image::imageops;
    Ok(match action {
        "rotate-left" => imageops::rotate270(image),
        "rotate-right" => imageops::rotate90(image),
        "mirror-x" => imageops::flip_horizontal(image),
        "mirror-y" => imageops::flip_vertical(image),
        "crop" => {
            // 归一化边界映射到原图像素，不依赖贴图缩放比例或屏幕 DPI。
            let [left, top, right, bottom] = region.ok_or("未指定裁剪范围")?;
            let edge = |n: f64, max: u32| (n.clamp(0., 1.) * max as f64).round() as u32;
            let (x, y) = (edge(left, image.width()), edge(top, image.height()));
            let (r, b) = (edge(right, image.width()), edge(bottom, image.height()));
            if r <= x || b <= y { return Err("裁剪区域过小".into()); }
            imageops::crop_imm(image, x, y, r - x, b - y).to_image()
        }
        _ => return Err("未知的图像操作".into()),
    })
}

#[tauri::command]
pub async fn pin_transform(
    app: AppHandle, pin_id: String, action: String, region: Option<[f64; 4]>,
) -> Result<(), String> {
    let id = pin_id.clone();
    replace_pin_from_decoded(app, pin_id, move || {
        let image = crate::screenshot::pin_composited(&id)?;
        transform_pin_image(&image, &action, region)
    }).await
}

#[test]
fn pin_transforms_respect_source_pixels() {
    let src = image::RgbaImage::from_fn(10, 20, |x, y| image::Rgba([x as u8, y as u8, 0, 255]));
    let cropped = transform_pin_image(&src, "crop", Some([0.1, 0.2, 0.9, 0.5])).unwrap();
    assert_eq!(cropped.dimensions(), (8, 6));
    assert_eq!(cropped.get_pixel(0, 0), src.get_pixel(1, 4));
    assert!(transform_pin_image(&src, "crop", Some([0.9, 0.5, 0., 1.])).is_err());
    let rotated = transform_pin_image(&src, "rotate-right", None).unwrap();
    assert_eq!(transform_pin_image(&rotated, "rotate-left", None).unwrap(), src);
    for mirror in ["mirror-x", "mirror-y"] {
        let flipped = transform_pin_image(&src, mirror, None).unwrap();
        assert_eq!(transform_pin_image(&flipped, mirror, None).unwrap(), src);
    }
}

/// 用剪贴板图片替换现有贴图。
#[tauri::command]
pub async fn pin_replace_from_clipboard(
    app: AppHandle,
    pin_id: String,
) -> Result<(), String> {
    replace_pin_from_decoded(app, pin_id, || {
        let read = unsafe { crate::platform::monitor::read_clipboard() };
        let png = match read {
            Ok((_, _, _, Some(png))) if !png.is_empty() => png,
            Ok(_) => return Err("剪贴板里没有图片".into()),
            Err(()) => return Err("剪贴板被占用,读取失败".into()),
        };
        image::load_from_memory(&png)
            .map(|image| image.into_rgba8())
            .map_err(|error| format!("图片解码失败: {error}"))
    })
    .await
}

/// 只保留本次运行中选中的窗口，窗口销毁时同步移除。
static SELECTED_PINS: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn deselect_pin(app: &AppHandle, id: &str) {
    let mut selected = SELECTED_PINS.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(i) = selected.iter().position(|s| s == id) {
        selected.swap_remove(i);
        let ids = selected.clone();
        drop(selected);
        let _ = app.emit("pin:selection", ids);
    }
}

#[tauri::command]
pub fn pin_selection(app: AppHandle, window: tauri::WebviewWindow, clear: bool) {
    let Some(id) = window.label().strip_prefix("pin-") else { return };
    let mut selected = SELECTED_PINS.lock().unwrap_or_else(|p| p.into_inner());
    if clear {
        selected.clear();
    } else if let Some(i) = selected.iter().position(|s| s == id) {
        selected.swap_remove(i);
    } else {
        selected.push(id.to_owned());
    }
    let ids = selected.clone();
    drop(selected);
    let _ = app.emit("pin:selection", ids);
}

#[tauri::command]
pub fn pin_move_selection(app: AppHandle, window: tauri::WebviewWindow, dx: i32, dy: i32) {
    use tauri::Manager;
    let ids = SELECTED_PINS.lock().unwrap_or_else(|p| p.into_inner()).clone();
    if !ids.iter().any(|id| window.label() == format!("pin-{id}")) { return; }
    for id in ids {
        if let Some(pin) = app.get_webview_window(&format!("pin-{id}")) {
            if let Ok(pos) = pin.outer_position() {
                let _ = pin.set_position(tauri::PhysicalPosition::new(
                    pos.x.saturating_add(dx), pos.y.saturating_add(dy),
                ));
            }
        }
    }
}

#[tauri::command]
pub async fn pin_replace_image_data(app: AppHandle, pin_id: String, data: String) -> Result<(), String> {
    replace_pin_from_decoded(app, pin_id, move || {
        if data.len() > 32 * 1024 * 1024 || !data.starts_with("data:image/") {
            return Err("请拖入不超过 24 MB 的图片".into());
        }
        let bytes = decode_data_url(&data)?;
        let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format().map_err(|e| e.to_string())?;
        let (w, h) = reader.into_dimensions().map_err(|_| "图片格式不支持")?;
        if w as u64 * h as u64 > 40_000_000 { return Err("图片像素过多".into()); }
        image::load_from_memory(&bytes).map(|img| img.into_rgba8()).map_err(|e| e.to_string())
    }).await
}

/// 用选中的图片文件替换现有贴图。
#[tauri::command]
pub async fn pin_replace_from_file(
    app: AppHandle,
    pin_id: String,
    path: String,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("图片路径为空".into());
    }
    let source = std::path::PathBuf::from(path);
    replace_pin_from_decoded(app, pin_id, move || {
        let bytes = std::fs::read(&source)
            .map_err(|error| format!("读取图片失败: {error}"))?;
        image::load_from_memory(&bytes)
            .map(|image| image.into_rgba8())
            .map_err(|error| format!("图片解码失败: {error}"))
    })
    .await
}

/// 在资源管理器中定位贴图缓存目录。
#[tauri::command]
pub async fn pin_open_folder(pin_id: String) -> Result<(), String> {
    let path = crate::screenshot::pin_path(&pin_id);
    let folder = path
        .parent()
        .ok_or_else(|| "贴图缓存目录不存在".to_string())?;
    open_in_explorer(folder.to_string_lossy().into_owned()).await
}

/// 开/关贴图窗口系统阴影。
#[tauri::command]
pub fn pin_set_shadow(
    app: AppHandle,
    pin_id: String,
    shadow: bool,
) -> Result<(), String> {
    use tauri::Manager;

    let window = app
        .get_webview_window(&format!("pin-{pin_id}"))
        .ok_or_else(|| "贴图窗口不存在".to_string())?;
    window
        .set_shadow(shadow)
        .map_err(|error| format!("设置贴图阴影失败: {error}"))?;
    disable_pin_window_rounding(&window);
    Ok(())
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinToolsState {
    revision: u64,
    visible: bool,
    editing: bool,
    scale_menu_open: bool,
    #[serde(skip)]
    presented_revision: Option<u64>,
    #[serde(skip)]
    source_path: Option<String>,
    #[serde(skip)]
    output_max_edge: u32,
}

static PIN_TOOLS_STATES: std::sync::LazyLock<
    Mutex<std::collections::HashMap<String, PinToolsState>>,
> = std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

pub(crate) fn forget_pin_tools(pin_id: &str) {
    PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner()).remove(pin_id);
}

fn set_pin_source(pin_id: &str, source_path: Option<String>, output_max_edge: u32) {
    let mut states = PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner());
    let state = states.entry(pin_id.to_owned()).or_default();
    state.source_path = source_path;
    state.output_max_edge = output_max_edge;
}

/// 前端先订阅事件再读取快照，覆盖工具窗首次加载时错过的显示请求。
#[tauri::command]
pub fn pin_tools_state(pin_id: String) -> PinToolsState {
    PIN_TOOLS_STATES
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(pin_id)
        .or_default()
        .clone()
}

/// 记录目标可见性，前端完成布局准备后再由 pin_tools_present 显示窗口。
#[tauri::command]
pub fn pin_tools_show(app: AppHandle, pin_id: String, visible: bool) -> Result<(), String> {
    use tauri::Manager;
    let Some(w) = app.get_webview_window(&format!("pin-tools-{pin_id}")) else {
        return Ok(());
    };
    let state = {
        let mut states = PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner());
        let state = states.entry(pin_id.clone()).or_default();
        if state.visible != visible {
            state.visible = visible;
            state.revision += 1;
        }
        state.clone()
    };
    if !visible {
        let _ = w.hide();
        if let Some(pin) = app.get_webview_window(&format!("pin-{pin_id}")) {
            let _ = pin.set_focus();
        }
    }
    app.emit_to(
        w.label(),
        "pin:tools-state",
        state,
    )
    .map_err(|error| error.to_string())
}

/// 隐藏的前端内容已切换到目标模式后，更新原生边界并显示工具窗。
#[tauri::command]
pub fn pin_tools_present(app: AppHandle, pin_id: String, revision: u64) -> Result<bool, String> {
    use tauri::Manager;
    let state = pin_tools_state(pin_id.clone());
    if state.revision != revision || !state.visible {
        return Ok(false);
    }
    let (Some(pin), Some(tools)) = (
        app.get_webview_window(&format!("pin-{pin_id}")),
        app.get_webview_window(&format!("pin-tools-{pin_id}")),
    ) else {
        return Ok(false);
    };
    if state.presented_revision != Some(revision) {
        position_pin_tools(&pin, &tools, state.editing, state.scale_menu_open);
        if !tools.is_visible().unwrap_or(false) {
            tools.show().map_err(|error| error.to_string())?;
        }
        let _ = tools.set_focus();
        if let Some(state) = PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner()).get_mut(&pin_id) {
            state.presented_revision = Some(revision);
        }
    }
    Ok(true)
}

/// 缩放菜单与编辑模式共用原生布局状态，避免异步 setSize 覆盖编辑窗尺寸。
#[tauri::command]
pub fn pin_tools_scale_menu(app: AppHandle, pin_id: String, open: bool) -> Result<(), String> {
    use tauri::Manager;
    let state = {
        let mut states = PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner());
        let state = states.entry(pin_id.clone()).or_default();
        if state.editing || state.scale_menu_open == open {
            return Ok(());
        }
        state.scale_menu_open = open;
        state.clone()
    };
    if let (Some(pin), Some(tools)) = (
        app.get_webview_window(&format!("pin-{pin_id}")),
        app.get_webview_window(&format!("pin-tools-{pin_id}")),
    ) {
        position_pin_tools(&pin, &tools, state.editing, state.scale_menu_open);
        app.emit_to(
            tools.label(),
            "pin:tools-state",
            state,
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn set_pin_tools_bounds(
    tools: &tauri::WebviewWindow<tauri::Wry>,
    position: tauri::PhysicalPosition<i32>,
    size: tauri::PhysicalSize<u32>,
) {
    if tools.outer_position().ok() != Some(position) {
        let _ = tools.set_position(position);
    }
    if tools.inner_size().ok() != Some(size) {
        let _ = tools.set_size(size);
    }
}

fn position_pin_tools(
    pin: &tauri::WebviewWindow<tauri::Wry>,
    tools: &tauri::WebviewWindow<tauri::Wry>,
    editing: bool,
    scale_menu_open: bool,
) {
    use tauri::{PhysicalPosition, PhysicalSize};

    let (Ok(pin_position), Ok(pin_size)) = (pin.inner_position(), pin.inner_size()) else { return };
    let monitor = pin.current_monitor().ok().flatten();
    let scale_factor = monitor
        .as_ref()
        .map(|monitor| monitor.scale_factor())
        .unwrap_or_else(|| tools.scale_factor().unwrap_or(1.0));
    let (position, size) = if let Some(monitor) = monitor {
        let work_area = monitor.work_area();
        if editing {
            calculate_pin_tools_bounds(
                pin_position,
                pin_size,
                work_area.position,
                work_area.size,
                scale_factor,
                true,
                scale_menu_open,
            )
        } else {
            calculate_pin_tools_rail_bounds(
                pin_position,
                pin_size,
                work_area.position,
                work_area.size,
                scale_factor,
                scale_menu_open,
            )
        }
    } else if editing {
        (
            PhysicalPosition::new(
                pin_position.x,
                pin_position.y.saturating_add(pin_size.height as i32),
            ),
            PhysicalSize::new(
                (640.0 * scale_factor).round() as u32,
                (160.0 * scale_factor).round() as u32,
            ),
        )
    } else {
        (
            PhysicalPosition::new(
                pin_position.x.saturating_add(pin_size.width as i32),
                pin_position.y,
            ),
            PhysicalSize::new(
                (160.0 * scale_factor).round() as u32,
                ((if scale_menu_open { 472.0 } else { 256.0 }) * scale_factor).round() as u32,
            ),
        )
    };
    set_pin_tools_bounds(tools, position, size);
}

fn calculate_pin_tools_rail_bounds(
    pin_position: tauri::PhysicalPosition<i32>,
    pin_size: tauri::PhysicalSize<u32>,
    work_position: tauri::PhysicalPosition<i32>,
    work_size: tauri::PhysicalSize<u32>,
    scale_factor: f64,
    scale_menu_open: bool,
) -> (tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>) {
    use tauri::{PhysicalPosition, PhysicalSize};

    let work_left = work_position.x;
    let work_top = work_position.y;
    let work_right = work_left + work_size.width as i32;
    let work_bottom = work_top + work_size.height as i32;
    let requested_width = ((160.0 * scale_factor).round() as u32).min(work_size.width);
    let requested_height =
        ((if scale_menu_open { 472.0 } else { 256.0 }) * scale_factor).round() as u32;
    let requested_height = requested_height.min(work_size.height);
    let pin_right = pin_position.x.saturating_add(pin_size.width as i32);
    let visible_pin_left = pin_position.x.clamp(work_left, work_right);
    let visible_pin_right = pin_right.clamp(work_left, work_right);
    let right_space = (work_right - visible_pin_right).max(0) as u32;
    let left_space = (visible_pin_left - work_left).max(0) as u32;
    // 透明区域还要容纳提示和调整面板，不能只按 44px 的按钮栏判断。
    let (x, width) = if right_space >= requested_width {
        (visible_pin_right, requested_width)
    } else if left_space >= requested_width {
        (visible_pin_left - requested_width as i32, requested_width)
    } else {
        return calculate_pin_tools_bounds(
            pin_position,
            pin_size,
            work_position,
            work_size,
            scale_factor,
            false,
            scale_menu_open,
        );
    };

    let visible_pin_top = pin_position.y.clamp(work_top, work_bottom);
    let max_y = work_bottom.saturating_sub(requested_height as i32);
    let y = visible_pin_top.clamp(work_top, max_y);
    (
        PhysicalPosition::new(x, y),
        PhysicalSize::new(width, requested_height),
    )
}

fn calculate_pin_tools_bounds(
    pin_position: tauri::PhysicalPosition<i32>,
    pin_size: tauri::PhysicalSize<u32>,
    work_position: tauri::PhysicalPosition<i32>,
    work_size: tauri::PhysicalSize<u32>,
    scale_factor: f64,
    editing: bool,
    scale_menu_open: bool,
) -> (tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>) {
    use tauri::{PhysicalPosition, PhysicalSize};

    let (requested_width, requested_height) = if editing {
        (
            (640.0 * scale_factor).round() as u32,
            (160.0 * scale_factor).round() as u32,
        )
    } else {
        (
            (160.0 * scale_factor).round() as u32,
            ((if scale_menu_open { 472.0 } else { 256.0 }) * scale_factor).round() as u32,
        )
    };
    let work_left = work_position.x;
    let work_top = work_position.y;
    let work_right = work_left + work_size.width as i32;
    let work_bottom = work_top + work_size.height as i32;
    let work_width = work_size.width;
    let work_height = work_size.height;
    let requested_width = requested_width.min(work_width);
    let requested_height = requested_height.min(work_height);
    let minimum_height = if editing {
        requested_height
    } else {
        ((256.0 * scale_factor).round() as u32).min(work_height)
    };
    let pin_right = pin_position.x.saturating_add(pin_size.width as i32);
    let pin_bottom = pin_position.y.saturating_add(pin_size.height as i32);
    let visible_pin_left = pin_position.x.clamp(work_left, work_right);
    let visible_pin_right = pin_right.clamp(work_left, work_right);
    let visible_pin_top = pin_position.y.clamp(work_top, work_bottom);
    let visible_pin_bottom = pin_bottom.clamp(work_top, work_bottom);
    let below_space = (work_bottom - visible_pin_bottom).max(0) as u32;
    let above_space = (visible_pin_top - work_top).max(0) as u32;
    let max_x = work_right.saturating_sub(requested_width as i32);
    let pin_left = pin_position.x.clamp(work_left, max_x);
    let available_right = work_right.saturating_sub(pin_left) as u32;
    let min_left_aligned_width = if editing {
        (320.0 * scale_factor).round() as u32
    } else {
        (44.0 * scale_factor).round() as u32
    };
    // 上下均放不下时先尝试两侧。编辑器至少保留可滚动工具条和调色板所需的宽度。
    if editing && below_space.max(above_space) < requested_height {
        let left = (visible_pin_left - work_left) as u32;
        let right = (work_right - visible_pin_right) as u32;
        let side_width = left.max(right).min(requested_width);
        let min_width = min_left_aligned_width.min(requested_width);
        let width = side_width.max(min_width);
        let side_overlap = width - side_width;
        let vertical_overlap = requested_height - below_space.max(above_space);
        if side_width >= min_width
            || u64::from(side_overlap) * u64::from(requested_height)
                < u64::from(vertical_overlap) * u64::from(requested_width)
        {
            let x = if right >= left { visible_pin_right } else { visible_pin_left - width as i32 };
            return (
                PhysicalPosition::new(
                    x.clamp(work_left, work_right - width as i32),
                    visible_pin_top.min(work_bottom - requested_height as i32),
                ),
                PhysicalSize::new(width, requested_height),
            );
        }
        let y = if below_space >= above_space { work_bottom - requested_height as i32 } else { work_top };
        return (PhysicalPosition::new(pin_left, y), PhysicalSize::new(requested_width, requested_height));
    }
    let (x, width) = if available_right >= min_left_aligned_width {
        (pin_left, requested_width.min(available_right))
    } else {
        let pin_center_x = pin_position.x.saturating_add(pin_size.width as i32 / 2);
        (
            pin_center_x
                .saturating_sub(requested_width as i32 / 2)
                .clamp(work_left, max_x),
            requested_width,
        )
    };

    let vertical_space = if below_space >= minimum_height {
        Some((true, below_space))
    } else if above_space >= minimum_height {
        Some((false, above_space))
    } else if below_space >= above_space && below_space > 0 {
        Some((true, below_space))
    } else if above_space > 0 {
        Some((false, above_space))
    } else {
        None
    };

    let (position, width, height) = if let Some((below, available_height)) = vertical_space {
        let height = requested_height.min(available_height);
        let y = if below {
            pin_bottom
        } else {
            pin_position.y - height as i32
        };
        (PhysicalPosition::new(x, y), width, height)
    } else {
        let right_space = (work_right - visible_pin_right).max(0) as u32;
        let left_space = (visible_pin_left - work_left).max(0) as u32;
        let available_side_width = right_space.max(left_space).min(requested_width);
        let side_width = if available_side_width > 0 {
            available_side_width
        } else {
            requested_width
        };
        let side_x = if right_space >= left_space {
            pin_right
        } else {
            pin_position.x.saturating_sub(side_width as i32)
        };
        let side_max_x = work_right.saturating_sub(side_width as i32);
        let height = requested_height;
        let max_y = work_bottom.saturating_sub(height as i32);
        (
            PhysicalPosition::new(
                side_x.clamp(work_left, side_max_x),
                pin_position.y.clamp(work_top, max_y),
            ),
            side_width,
            height,
        )
    };

    (position, PhysicalSize::new(width, height))
}

#[cfg(test)]
mod pin_window_geometry_tests {
    use super::pin_outer_position_for_inner_origin;
    use super::pin_needs_visibility_restore;
    use tauri::PhysicalPosition;

    #[test]
    fn shadow_inset_is_removed_from_outer_position() {
        let outer = PhysicalPosition::new(400, 300);
        let inner = PhysicalPosition::new(412, 302);
        let target_inner = PhysicalPosition::new(400, 300);

        assert_eq!(
            pin_outer_position_for_inner_origin(target_inner, outer, inner),
            PhysicalPosition::new(388, 298),
        );
    }

    #[test]
    fn zero_inset_keeps_outer_position() {
        let position = PhysicalPosition::new(400, 300);

        assert_eq!(
            pin_outer_position_for_inner_origin(position, position, position),
            position,
        );
    }

    #[test]
    fn hidden_minimized_or_cloaked_pin_is_restored_unless_closing() {
        assert!(pin_needs_visibility_restore(false, false, false, false));
        assert!(pin_needs_visibility_restore(true, true, false, false));
        assert!(pin_needs_visibility_restore(true, false, true, false));
        assert!(!pin_needs_visibility_restore(true, false, false, false));
        assert!(!pin_needs_visibility_restore(false, true, true, true));
    }
}

#[cfg(test)]
mod pin_tools_layout_tests {
    use super::calculate_pin_tools_bounds;
    use super::calculate_pin_tools_rail_bounds;
    use tauri::{PhysicalPosition, PhysicalSize};

    #[test]
    fn normal_toolbar_stays_right_of_pin_when_space_allows() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(200, 100),
            PhysicalSize::new(500, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            1.0,
            false,
        );

        assert_eq!(position, PhysicalPosition::new(700, 100));
        assert_eq!(size, PhysicalSize::new(160, 256));
    }

    #[test]
    fn normal_toolbar_moves_left_of_pin_when_right_space_is_short() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(1500, 100),
            PhysicalSize::new(400, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            1.0,
            false,
        );

        assert_eq!(position, PhysicalPosition::new(1340, 100));
        assert_eq!(size, PhysicalSize::new(160, 256));
    }

    #[test]
    fn normal_toolbar_uses_below_pin_when_both_sides_are_tight() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(0, 100),
            PhysicalSize::new(1000, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1000, 1000),
            1.0,
            false,
        );

        assert_eq!(position, PhysicalPosition::new(0, 500));
        assert_eq!(size, PhysicalSize::new(160, 256));
    }

    #[test]
    fn scale_menu_stays_right_of_pin() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(200, 100),
            PhysicalSize::new(500, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            1.0,
            true,
        );

        assert_eq!(position, PhysicalPosition::new(700, 100));
        assert_eq!(size, PhysicalSize::new(160, 472));
    }

    #[test]
    fn scale_menu_keeps_below_pin_when_neither_side_has_space() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(0, 400),
            PhysicalSize::new(1000, 300),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1000, 1000),
            1.0,
            true,
        );

        assert_eq!(position, PhysicalPosition::new(0, 700));
        assert_eq!(size, PhysicalSize::new(160, 300));
    }

    #[test]
    fn rail_reserves_tip_width_on_the_other_side() {
        let (position, size) = calculate_pin_tools_rail_bounds(
            PhysicalPosition::new(400, 100),
            PhysicalSize::new(530, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1000, 800),
            1.0,
            false,
        );
        assert_eq!(position, PhysicalPosition::new(240, 100));
        assert_eq!(size, PhysicalSize::new(160, 256));
    }

    #[test]
    fn tall_pin_uses_side_space_for_the_editor_instead_of_a_thin_strip() {
        let (position, size) = calculate_pin_tools_bounds(
            PhysicalPosition::new(-1200, 30),
            PhysicalSize::new(1100, 1000),
            PhysicalPosition::new(-1920, 0),
            PhysicalSize::new(1920, 1080),
            1.0,
            true,
            false,
        );
        assert_eq!(size, PhysicalSize::new(640, 160));
        assert_eq!(position, PhysicalPosition::new(-1840, 30));
    }

    #[test]
    fn annotation_toolbar_stays_left_aligned_below_pin() {
        let (position, size) = calculate_pin_tools_bounds(
            PhysicalPosition::new(200, 100),
            PhysicalSize::new(500, 400),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            1.0,
            true,
            false,
        );

        assert_eq!(position, PhysicalPosition::new(200, 500));
        assert_eq!(size, PhysicalSize::new(640, 160));
    }
}

const PIN_CONTEXT_MENU_ID_PREFIX: &str = "pin-context-menu:";
const PIN_SIZE_PRESETS: [u32; 7] = [50, 75, 100, 125, 150, 200, 300];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PinContextMenuActionPayload {
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    group_name: Option<String>,
}

fn encode_context_menu_component(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(value.len() * 2);
    for byte in value.as_bytes() {
        encoded.push(HEX[(byte >> 4) as usize] as char);
        encoded.push(HEX[(byte & 0x0f) as usize] as char);
    }
    encoded
}

fn decode_context_menu_component(value: &str) -> Option<String> {
    if value.len() % 2 != 0 {
        return None;
    }
    let decode_nibble = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    };
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let high = decode_nibble(pair[0])?;
        let low = decode_nibble(pair[1])?;
        decoded.push((high << 4) | low);
    }
    String::from_utf8(decoded).ok()
}

fn context_menu_item_id(pin_id: &str, action: &str, group_name: Option<&str>) -> String {
    let mut id = format!(
        "{PIN_CONTEXT_MENU_ID_PREFIX}{}:{}",
        encode_context_menu_component(pin_id),
        encode_context_menu_component(action),
    );
    if let Some(group_name) = group_name {
        id.push(':');
        id.push_str(&encode_context_menu_component(group_name));
    }
    id
}

fn format_menu_dimension(value: f64) -> String {
    if value.fract().abs() < f64::EPSILON {
        format!("{value:.0}")
    } else {
        format!("{value}")
    }
}

/// 解析贴图右键菜单项 ID，并把动作定向发送回对应的贴图窗口。
pub(crate) fn handle_pin_context_menu_event(app: &AppHandle, menu_id: &str) {
    let Some(encoded) = menu_id.strip_prefix(PIN_CONTEXT_MENU_ID_PREFIX) else {
        return;
    };
    let mut parts = encoded.splitn(3, ':');
    let (Some(pin_id), Some(action)) = (parts.next(), parts.next()) else {
        return;
    };
    let Some(pin_id) = decode_context_menu_component(pin_id) else {
        return;
    };
    let Some(action) = decode_context_menu_component(action) else {
        return;
    };
    let group_name = match parts.next() {
        Some(value) => match decode_context_menu_component(value) {
            Some(value) => Some(value),
            None => return,
        },
        None => None,
    };
    let payload = PinContextMenuActionPayload { action, group_name };
    let _ = app.emit_to(
        format!("pin-{pin_id}"),
        "pin:context-menu-action",
        payload,
    );
}

/// 在贴图窗口弹出系统原生右键菜单，避免菜单被图片尺寸的 WebView 视口裁剪。
#[tauri::command]
pub fn pin_show_context_menu(
    app: AppHandle,
    pin_id: String,
    x: f64,
    y: f64,
    tools_visible: bool,
    shadow_enabled: bool,
    opacity: u8,
    editing: bool,
    can_undo: bool,
    current_width: f64,
    current_height: f64,
    original_width: Option<f64>,
    original_height: Option<f64>,
    groups: Vec<String>,
    current_group: String,
) -> Result<(), String> {
    use tauri::menu::{CheckMenuItemBuilder, Menu, MenuItemBuilder, PredefinedMenuItem, Submenu};
    use tauri::{LogicalPosition, Manager};

    let window = app
        .get_webview_window(&format!("pin-{pin_id}"))
        .ok_or_else(|| "贴图窗口不存在".to_string())?;
    let menu = Menu::new(&app).map_err(|error| format!("创建贴图菜单失败: {error}"))?;
    let append = |item: &dyn tauri::menu::IsMenuItem<tauri::Wry>| -> Result<(), String> {
        menu.append(item)
            .map_err(|error| format!("添加贴图菜单项失败: {error}"))
    };
    let separator = || -> Result<PredefinedMenuItem<tauri::Wry>, String> {
        PredefinedMenuItem::separator(&app)
            .map_err(|error| format!("创建贴图菜单分隔线失败: {error}"))
    };
    let item =
        |action: &str, label: &str, enabled: bool, group_name: Option<&str>| {
            MenuItemBuilder::with_id(
                context_menu_item_id(&pin_id, action, group_name),
                label,
            )
            .enabled(enabled)
            .build(&app)
            .map_err(|error| format!("创建贴图菜单项失败: {error}"))
        };
    let check_item =
        |action: &str, label: &str, checked: bool, group_name: Option<&str>| {
            CheckMenuItemBuilder::with_id(
                context_menu_item_id(&pin_id, action, group_name),
                label,
            )
            .checked(checked)
            .build(&app)
            .map_err(|error| format!("创建贴图菜单项失败: {error}"))
        };

    append(&item("copy", "复制图像", true, None)?)?;
    append(&item("save", "图像另存为…", true, None)?)?;
    append(&separator()?)?;
    append(&check_item("tools", "编辑工具栏", tools_visible, None)?)?;
    append(&check_item("shadow", "窗口阴影", shadow_enabled, None)?)?;
    append(&check_item("topmost", "保持置顶", window.is_always_on_top().unwrap_or(true), None)?)?;
    if original_width.is_some() && !editing {
        append(&item("crop", "裁剪贴图…", true, None)?)?;
        append(&item("mini", "局部缩略图…", true, None)?)?;
    }
    append(&separator()?)?;

    let scale_submenu = Submenu::with_items(
        &app,
        "缩放",
        true,
        &[
            &item("scale:down", "缩小 10%", true, None)?,
            &item("scale:up", "放大 10%", true, None)?,
            &item("scale:100", "原始大小", true, None)?,
        ],
    )
    .map_err(|error| format!("创建缩放子菜单失败: {error}"))?;
    append(&scale_submenu)?;

    let opacity_submenu = Submenu::with_items(
        &app,
        format!("透明度 ({}%)", opacity.clamp(10, 100)),
        !editing,
        &[
            &item("opacity:adjust", "调节透明度…    Ctrl + 滚轮", true, None)?,
            &item("opacity:reset", "恢复默认 (100%)", true, None)?,
        ],
    )
    .map_err(|error| format!("创建透明度子菜单失败: {error}"))?;
    append(&opacity_submenu)?;

    let image_submenu = Submenu::with_items(
        &app,
        "图像处理",
        true,
        &[
            &item("image:adjust", "图像调整…", true, None)?,
            &item("image:grayscale", "转换为灰度", true, None)?,
            &item("rotate-left", "向左旋转 90°", original_width.is_some() && !editing, None)?,
            &item("rotate-right", "向右旋转 90°", original_width.is_some() && !editing, None)?,
            &item("mirror-x", "水平镜像", original_width.is_some() && !editing, None)?,
            &item("mirror-y", "垂直镜像", original_width.is_some() && !editing, None)?,
        ],
    )
    .map_err(|error| format!("创建图像处理子菜单失败: {error}"))?;
    append(&image_submenu)?;
    append(&separator()?)?;

    append(&item("paste", "粘贴", true, None)?)?;
    append(&item("replace", "替换为文件…", true, None)?)?;

    let group_submenu = Submenu::new(&app, "移动到分组", true)
        .map_err(|error| format!("创建分组子菜单失败: {error}"))?;
    let append_group = |item: &dyn tauri::menu::IsMenuItem<tauri::Wry>| -> Result<(), String> {
        group_submenu
            .append(item)
            .map_err(|error| format!("添加分组菜单项失败: {error}"))
    };
    let has_current_group = !current_group.trim().is_empty();
    append_group(&item(
        "group:none",
        if has_current_group { "移出分组" } else { "未分组" },
        has_current_group,
        None,
    )?)?;
    for group_name in &groups {
        if group_name.trim().is_empty() {
            continue;
        }
        append_group(&check_item(
            "group:assign",
            group_name,
            current_group == *group_name,
            Some(group_name),
        )?)?;
    }
    append_group(&separator()?)?;
    append_group(&item("group:create", "新建分组…", true, None)?)?;
    append(&group_submenu)?;

    append(&item("folder", "在文件夹中查看", true, None)?)?;
    append(&separator()?)?;
    append(&item("close", "关闭", true, None)?)?;
    append(&item("undo", "撤销", editing && can_undo, None)?)?;

    let size_submenu = Submenu::new(
        &app,
        format!(
            "{} × {}",
            format_menu_dimension(current_width),
            format_menu_dimension(current_height)
        ),
        true,
    )
    .map_err(|error| format!("创建尺寸子菜单失败: {error}"))?;
    let append_size = |item: &dyn tauri::menu::IsMenuItem<tauri::Wry>| -> Result<(), String> {
        size_submenu
            .append(item)
            .map_err(|error| format!("添加尺寸菜单项失败: {error}"))
    };
    for percent in PIN_SIZE_PRESETS {
        let label = if percent == 100 {
            match (original_width, original_height) {
                (Some(width), Some(height)) => format!(
                    "原始尺寸 {} × {}",
                    format_menu_dimension(width),
                    format_menu_dimension(height)
                ),
                _ => "100%".to_string(),
            }
        } else {
            format!("{percent}%")
        };
        append_size(&item(
            &format!("size:{percent}"),
            &label,
            true,
            None,
        )?)?;
    }
    append(&size_submenu)?;

    let popup_result = window.popup_menu_at(&menu, LogicalPosition::new(x, y));
    // 原生菜单关闭后显式恢复贴图窗口焦点，避免透明置顶窗口留在桌面后层。
    let _ = window.set_focus();
    popup_result.map_err(|error| format!("打开贴图菜单失败: {error}"))
}

/// 贴图图像调整:烘焙到原图(灰度/亮度/对比度/饱和度),标注层保留。
#[tauri::command]
pub fn pin_apply_adjustments(
    app: AppHandle,
    pin_id: String,
    grayscale: bool,
    brightness: f32,
    contrast: f32,
    saturation: f32,
) -> Result<(), String> {
    let path = crate::screenshot::pin_path(&pin_id);
    let base_png = std::fs::read(&path).map_err(|e| format!("读取贴图失败: {e}"))?;
    let mut img = image::load_from_memory(&base_png)
        .map_err(|e| format!("贴图解码失败: {e}"))?
        .into_rgba8();
    let adj = crate::screenshot::Adjustments { grayscale, brightness, contrast, saturation };
    crate::screenshot::apply_adjustments(&mut img, &adj);
    let png = crate::screenshot::encode_png(&img)?;
    std::fs::write(&path, png).map_err(|e| format!("贴图写回失败: {e}"))?;
    log::info!("贴图图像调整已应用: {pin_id}");
    // 通知贴图窗口刷新(绕过图片缓存)
    use tauri::Manager;
    if let Some(win) = app.get_webview_window(&format!("pin-{pin_id}")) {
        let _ = win.emit("pin:refresh", ());
    }
    Ok(())
}

/// 贴图编辑态同步:通知贴图窗口进入/退出编辑,并更新工具条按钮高亮。
#[tauri::command]
pub fn pin_edit_state(app: AppHandle, pin_id: String, editing: bool) -> Result<(), String> {
    use tauri::Manager;
    let state = {
        let mut states = PIN_TOOLS_STATES.lock().unwrap_or_else(|p| p.into_inner());
        let state = states.entry(pin_id.clone()).or_default();
        if state.editing != editing || (editing && !state.visible) {
            state.editing = editing;
            state.scale_menu_open = false;
            state.visible |= editing;
            state.revision += 1;
        }
        state.clone()
    };
    if let Some(pin) = app.get_webview_window(&format!("pin-{pin_id}")) {
        let _ = pin.emit("pin:edit", serde_json::json!({ "pinId": pin_id, "editing": editing }));
    }
    if let Some(tools) = app.get_webview_window(&format!("pin-tools-{pin_id}")) {
        app.emit_to(
            tools.label(),
            "pin:tools-state",
            state,
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 贴图编辑:把标注层(透明 PNG dataURL)单独存盘(不烘焙进原图),
/// 便于下次继续编辑;显示/复制/保存时再实时合成。
#[tauri::command]
pub fn pin_annotation_save(
    pin_id: String,
    annotation_png: Option<String>,
    annotation_json: Option<String>,
) -> Result<(), String> {
    let ann_path = crate::screenshot::pin_annotation_path(&pin_id);
    let json_path = crate::screenshot::pin_annotation_json_path(&pin_id);
    let ann = annotation_png.as_deref().and_then(|s| {
        if s.is_empty() { None } else { Some(decode_data_url(s)) }
    }).transpose()?;
    match ann {
        Some(bytes) => {
            std::fs::write(&ann_path, bytes).map_err(|e| format!("标注层写入失败: {e}"))?;
            // 对象数据(下次编辑恢复为可编辑对象)
            if let Some(js) = annotation_json.filter(|s| !s.is_empty()) {
                std::fs::write(&json_path, js).map_err(|e| format!("标注对象写入失败: {e}"))?;
            } else {
                let _ = std::fs::remove_file(&json_path);
            }
            log::info!("贴图标注已保存: {}", ann_path.display());
        }
        None => {
            let _ = std::fs::remove_file(&ann_path);
            let _ = std::fs::remove_file(&json_path);
        }
    }
    Ok(())
}

/// 读取贴图标注层(编辑时作为初始内容加载,data URL 返回)。
#[tauri::command]
pub fn pin_annotation_get(pin_id: String) -> Result<(Option<String>, Option<String>), String> {
    use base64::Engine as _;
    let png_path = crate::screenshot::pin_annotation_path(&pin_id);
    let json_path = crate::screenshot::pin_annotation_json_path(&pin_id);
    let png = std::fs::read(&png_path).ok().map(|b| {
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&b))
    });
    let json = std::fs::read_to_string(&json_path).ok().filter(|s| !s.is_empty());
    Ok((png, json))
}

/// 关闭贴图窗口(连带工具条窗口与缓存文件)。
#[tauri::command]
pub fn pin_close(app: AppHandle, pin_id: String) -> Result<(), String> {
    use tauri::Manager;
    mark_pin_close_requested(&pin_id);
    forget_pin_tools(&pin_id);
    if let Some(w) = app.get_webview_window(&format!("pin-tools-{pin_id}")) {
        let _ = w.close();
    }
    let label = format!("pin-{pin_id}");
    if let Some(w) = app.get_webview_window(&label) {
        if w.close().is_err() {
            clear_pin_close_requested(&pin_id);
        }
    } else {
        clear_pin_close_requested(&pin_id);
    }
    let _ = std::fs::remove_file(crate::screenshot::pin_path(&pin_id));
    let _ = std::fs::remove_file(crate::screenshot::pin_text_path(&pin_id));
    let _ = std::fs::remove_file(crate::screenshot::pin_text_path(&pin_id));
    let _ = std::fs::remove_file(crate::screenshot::pin_annotation_path(&pin_id));
    let _ = std::fs::remove_file(crate::screenshot::pin_annotation_json_path(&pin_id));
    Ok(())
}

/// 同步贴图工具条位置，常规态靠图片右侧，编辑态优先在图片上下方左对齐。
pub fn sync_pin_tools(app: &AppHandle, pin_id: &str) {
    use tauri::Manager;
    let (Some(pin), Some(tools)) = (
        app.get_webview_window(&format!("pin-{pin_id}")),
        app.get_webview_window(&format!("pin-tools-{pin_id}")),
    ) else {
        return;
    };
    let state = pin_tools_state(pin_id.to_string());
    if state.presented_revision == Some(state.revision) {
        position_pin_tools(&pin, &tools, state.editing, state.scale_menu_open);
    }
}

/// 贴图缩放(滚轮):按比例调整贴图窗口大小(等比)。
#[tauri::command]
pub fn pin_set_scale(app: AppHandle, pin_id: String, scale: f64) -> Result<(), String> {
    use tauri::Manager;
    let label = format!("pin-{pin_id}");
    let Some(w) = app.get_webview_window(&label) else {
        return Err("贴图窗口不存在".into());
    };
    let Some(size) = w.inner_size().ok() else {
        return Err("读取贴图尺寸失败".into());
    };
    let nw = ((size.width as f64 * scale) as u32).clamp(80, 8000);
    let nh = ((size.height as f64 * scale) as u32).clamp(60, 8000);
    let _ = w.set_size(tauri::PhysicalSize::new(nw, nh));
    // 工具条跟随贴图新位置并保持当前编辑态的停靠方式。
    sync_pin_tools(&app, &pin_id);
    Ok(())
}

/// 贴图绝对缩放(按原始图片百分比),供工具条缩放菜单使用。
#[tauri::command]
pub fn pin_set_scale_abs(app: AppHandle, pin_id: String, percent: u32) -> Result<(), String> {
    use tauri::Manager;
    let Some(w) = app.get_webview_window(&format!("pin-{pin_id}")) else {
        return Err("贴图窗口不存在".into());
    };
    let ratio = (percent as f64 / 100.0).clamp(0.05, 8.0);
    let text_path = crate::screenshot::pin_text_path(&pin_id);
    if text_path.exists() {
        let text = std::fs::read_to_string(text_path)
            .map_err(|error| format!("读取文本贴图失败: {error}"))?;
        let (width, height) = text_pin_dimensions(&text);
        let nw = ((width as f64 * ratio).round() as u32).clamp(20, 20000);
        let nh = ((height as f64 * ratio).round() as u32).clamp(20, 20000);
        let _ = w.set_size(tauri::PhysicalSize::new(nw, nh));
        sync_pin_tools(&app, &pin_id);
        return Ok(());
    }
    // 原始图片尺寸
    let path = crate::screenshot::pin_path(&pin_id);
    let img = image::open(&path).map_err(|e| format!("读取贴图失败: {e}"))?;
    let nw = ((img.width() as f64 * ratio).round() as u32).clamp(20, 20000);
    let nh = ((img.height() as f64 * ratio).round() as u32).clamp(20, 20000);
    let _ = w.set_size(tauri::PhysicalSize::new(nw, nh));
    sync_pin_tools(&app, &pin_id);
    Ok(())
}

/// 系统"另存为"对话框(IFileSaveDialog),`default_stem` 为默认文件名主干,`last_dir` 记忆目录。
fn save_png_dialog(default_stem: &str, last_dir: &str) -> Result<Option<String>, String> {
    save_file_dialog(default_stem, last_dir, "png", "保存图像")
}

fn save_file_dialog(default_stem: &str, last_dir: &str, extension: &str, title: &str) -> Result<Option<String>, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{FileSaveDialog, IFileSaveDialog, SHCreateItemFromParsingName, SIGDN_FILESYSPATH};

    let hwnd: HWND = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    unsafe {
        let dialog: IFileSaveDialog =
            CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("创建对话框失败: {e}"))?;
        let title: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = dialog.SetTitle(windows::core::PCWSTR(title.as_ptr()));
        let name: Vec<u16> = format!("{default_stem}.{extension}\0").encode_utf16().collect();
        let _ = dialog.SetFileName(windows::core::PCWSTR(name.as_ptr()));
        // 记忆目录:上一次保存位置
        if !last_dir.trim().is_empty() {
            let wide: Vec<u16> = last_dir.trim().encode_utf16().chain(std::iter::once(0)).collect();
            if let Ok(item) = SHCreateItemFromParsingName::<_, _, windows::Win32::UI::Shell::IShellItem>(
                windows::core::PCWSTR(wide.as_ptr()),
                None,
            ) {
                let _ = dialog.SetFolder(&item);
            }
        }
        if dialog.Show(hwnd).is_err() {
            return Ok(None);
        }
        let item = dialog.GetResult().map_err(|e| format!("获取结果失败: {e}"))?;
        let path_pwstr = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|e| format!("获取路径失败: {e}"))?;
        let mut len = 0usize;
        while *path_pwstr.0.add(len) != 0 {
            len += 1;
        }
        let path = String::from_utf16_lossy(std::slice::from_raw_parts(path_pwstr.0, len));
        CoTaskMemFree(Some(path_pwstr.0 as *const _));
        Ok(Some(path))
    }
}

/// 解析 data URL(`data:image/png;base64,...`)为 PNG 字节。
fn decode_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    let payload = data_url
        .split_once(',')
        .map(|(_, p)| p)
        .unwrap_or(data_url);
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("标注层 base64 解码失败: {e}"))
}

/// 贴图图片路径(前端 ScreenPin 拉取用)。
#[tauri::command]
pub fn pin_image_path(pin_id: String) -> Result<Option<String>, String> {
    let path = crate::screenshot::pin_path(&pin_id);
    if path.exists() {
        Ok(Some(path.to_string_lossy().into_owned()))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub fn pin_text_get(pin_id: String) -> Result<Option<String>, String> {
    let path = crate::screenshot::pin_text_path(&pin_id);
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取文本贴图失败: {error}")),
    }
}

/// 贴图窗口内容复制到剪贴板。
#[tauri::command]
pub async fn pin_copy(pin_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let text_path = crate::screenshot::pin_text_path(&pin_id);
        if text_path.exists() {
            let text = std::fs::read_to_string(text_path)
                .map_err(|error| format!("读取文本贴图失败: {error}"))?;
            return crate::platform::writer::submit(
                crate::platform::writer::WritePayload::Text { text, html: None },
                5000,
            );
        }
        // 输出 = 原图 + 标注层合成
        let img = crate::screenshot::pin_composited(&pin_id)?;
        let state = pin_tools_state(pin_id);
        crate::screenshot::copy_image(img, state.source_path, state.output_max_edge)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// 贴图窗口内容另存为(系统保存对话框)。
#[tauri::command]
pub fn pin_save(pin_id: String) -> Result<Option<String>, String> {
    let text_path = crate::screenshot::pin_text_path(&pin_id);
    if text_path.exists() {
        let text = std::fs::read_to_string(text_path)
            .map_err(|error| format!("读取文本贴图失败: {error}"))?;
        let Some(dest) = save_file_dialog("NexClip", "", "txt", "保存文本")? else {
            return Ok(None);
        };
        std::fs::write(&dest, text).map_err(|error| format!("保存文本失败: {error}"))?;
        return Ok(Some(dest));
    }
    // 输出 = 原图 + 标注层合成
    let img = crate::screenshot::pin_composited(&pin_id)?;
    let Some(dest) = save_png_dialog("NexClip", "")? else {
        return Ok(None);
    };
    let output = crate::screenshot::output_image(img, pin_tools_state(pin_id).output_max_edge);
    let png = crate::screenshot::encode_png(&output)?;
    std::fs::write(&dest, png).map_err(|e| format!("保存失败: {e}"))?;
    Ok(Some(dest))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{HistoryItem, ORIGIN_LOCAL, ORIGIN_MANUAL, ORIGIN_REMOTE};

    #[test]
    fn pin_source_stays_with_its_image_and_is_not_exposed_to_the_toolbar() {
        let pin = uuid::Uuid::new_v4().to_string();
        let path = r"C:\Apps\Editor.exe";
        set_pin_source(&pin, Some(path.into()), 1920);
        let state = pin_tools_state(pin.clone());
        assert_eq!(state.output_max_edge, 1920);
        assert_eq!(state.source_path.as_deref(), Some(path));
        assert!(serde_json::to_value(state).unwrap().get("sourcePath").is_none());
        set_pin_source(&pin, None, 0);
        assert_eq!(pin_tools_state(pin.clone()).output_max_edge, 0);
        assert!(pin_tools_state(pin.clone()).source_path.is_none());
        forget_pin_tools(&pin);
        assert!(!PIN_TOOLS_STATES.lock().unwrap().contains_key(&pin));
    }

    fn item(origin: i32, device_id: &str, text: Option<&str>) -> HistoryItem {
        HistoryItem {
            id: 1,
            server_id: Some(1),
            entry_type: "Text".into(),
            text: text.map(str::to_string),
            html: None,
            image_path: None,
            image_ref: None,
            file_paths_json: None,
            content_hash: Some("h".into()),
            device_id: device_id.into(),
            device_name: Some("Phone".into()),
            source_app_name: None,
            source_app_path: None,
            source_app_icon: None,
            created_at_ticks: 0,
            origin,
            starred: false,
            remark: None,
            oversized: false,
        }
    }

    #[test]
    fn edited_rich_text_never_pastes_the_original_fragment() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::history::HistoryStore::open(dir.path()).unwrap();
        let mut row = item(ORIGIN_LOCAL, "pc", Some("old"));
        row.html = Some("<b>old</b>".into());
        let id = store.insert_local(&row).unwrap();
        store.update_text(id, "old").unwrap();
        assert_eq!(store.find_by_id(id).unwrap().unwrap().html, row.html);
        store.update_text(id, "new").unwrap();
        let edited = store.find_by_id(id).unwrap().unwrap();
        assert!(matches!(payload_from_item(&edited, true).unwrap(),
            crate::platform::writer::WritePayload::Text { text, html: None } if text == "new"));
        assert_eq!(store.pending_uploads(1).unwrap(), vec![(id, 2)]);
    }

    #[test]
    fn ordinary_remote_clipboard_is_not_chat() {
        // origin=1 且无 isManual 标记 = 普通剪贴板同步,不应混进互传会话。
        assert!(!is_chat_message(&item(ORIGIN_REMOTE, "peer", Some("333826"))));
    }

    #[test]
    fn local_echo_from_self_is_not_chat() {
        assert!(!is_chat_message(&item(ORIGIN_REMOTE, "me", Some("echo"))));
    }

    #[test]
    fn local_capture_is_not_chat() {
        assert!(!is_chat_message(&item(ORIGIN_LOCAL, "me", Some("copy"))));
    }

    #[test]
    fn manual_send_is_chat() {
        assert!(is_chat_message(&item(ORIGIN_MANUAL, "me", Some("hi"))));
    }

    #[test]
    fn manual_image_is_chat() {
        let mut image = item(ORIGIN_REMOTE, "peer", Some("clipboard.png"));
        image.entry_type = "Image".into();
        image.image_path = Some("C:\\cache\\peer.png".into());
        image.source_app_name = Some("即时互传".into());
        assert!(is_chat_message(&image));
        image.image_path = None;
        image.image_ref = Some("remote.png".into());
        assert!(is_chat_message(&image));
    }

    #[test]
    fn empty_text_is_not_chat() {
        assert!(!is_chat_message(&item(ORIGIN_REMOTE, "peer", Some("   "))));
    }
}
