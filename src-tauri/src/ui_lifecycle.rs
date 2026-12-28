//! UI state lives in Rust so destroying a WebView never stops the background services.
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

pub const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollState {
    pub top: f64,
    pub count: usize,
    pub anchor_id: Option<String>,
    pub anchor_index: Option<usize>,
    pub anchor_offset: Option<f64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewState {
    pub search: String,
    pub category: String,
    pub selected_id: Option<i64>,
    pub scroll: ScrollState,
}

impl Default for ViewState {
    fn default() -> Self {
        Self { search: String::new(), category: "all".into(), selected_id: None, scroll: ScrollState::default() }
    }
}

#[derive(Default)]
struct Inner {
    visible: bool,
    ready: bool,
    first_entry_y: Option<f64>,
    generation: u64,
    view: ViewState,
    requested_at: Option<Instant>,
}

#[derive(Default)]
pub struct UiLifecycle(Mutex<Inner>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub visible: bool,
    pub pinned: bool,
    pub view: ViewState,
}

#[tauri::command]
pub fn main_ui_state(app: AppHandle) -> Snapshot {
    let state = app.state::<UiLifecycle>();
    let inner = state.0.lock().unwrap_or_else(|p| p.into_inner());
    Snapshot { visible: inner.visible, pinned: crate::pinned(), view: inner.view.clone() }
}

#[tauri::command]
pub fn main_ui_save(app: AppHandle, mut view: ViewState) {
    // Store only small navigation metadata, never history rows or image bytes.
    view.search = view.search.chars().take(1000).collect();
    if !["all", "Text", "Image", "File", "url", "chat", "starred"].contains(&view.category.as_str()) {
        view.category = "all".into();
    }
    view.scroll.count = view.scroll.count.min(10_000);
    app.state::<UiLifecycle>().0.lock().unwrap_or_else(|p| p.into_inner()).view = view;
}

#[tauri::command]
pub fn main_ui_ready(app: AppHandle, first_entry_y: Option<f64>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = handle.state::<UiLifecycle>();
        let mut inner = state.0.lock().unwrap_or_else(|p| p.into_inner());
        // 分类或批量操作栏变化只更新下次呼出的位置，不移动正在操作的窗口。
        inner.first_entry_y = first_entry_y;
        let reveal = !inner.ready && inner.visible;
        inner.ready = true;
        if !reveal { return; }
        let started = inner.requested_at.take();
        drop(inner);
        if let Some(window) = handle.get_webview_window("main") {
            reveal_main(&window, first_entry_y);
        }
        if let Some(started) = started {
            log::info!("Main UI ready in {} ms", started.elapsed().as_millis());
        }
    });
}

fn reveal_main(window: &tauri::WebviewWindow, first_entry_y: Option<f64>) {
    crate::position_main_at_cursor(window, first_entry_y);
    let _ = window.show();
    let _ = window.set_focus();
}

pub fn show(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = handle.state::<UiLifecycle>();
        let (ready, first_entry_y) = {
            let mut inner = state.0.lock().unwrap_or_else(|p| p.into_inner());
            inner.visible = true;
            inner.generation += 1;
            inner.requested_at = (!inner.ready).then(Instant::now);
            (inner.ready, inner.first_entry_y)
        };
        let existing = handle.get_webview_window("main");
        let window = match existing {
            Some(window) => window,
            None => {
                let Some(config) = handle.config().app.windows.iter().find(|w| w.label == "main") else { return };
                let (width, height, legacy_outer) = {
                    let state = handle.state::<std::sync::Arc<Mutex<crate::AppState>>>();
                    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
                    let width = guard.settings.window_width;
                    let height = guard.settings.window_height;
                    (
                        if width > 0.0 { width.max(320.0) } else { config.width },
                        if height > 0.0 { height.max(420.0) } else { config.height },
                        !guard.settings.window_size_is_inner && width > 0.0 && height > 0.0,
                    )
                };
                match WebviewWindowBuilder::from_config(&handle, config)
                    .and_then(|builder| builder.visible(false).inner_size(width, height).always_on_top(crate::pinned()).build()) {
                    Ok(window) => {
                        // 在首次显示前换算旧版外框尺寸。边距随 Windows 版本和 DPI 变化。
                        if legacy_outer {
                            if let (Ok(inner), Ok(outer), Ok(scale)) =
                                (window.inner_size(), window.outer_size(), window.scale_factor())
                            {
                                let dx = outer.width.saturating_sub(inner.width) as f64 / scale;
                                let dy = outer.height.saturating_sub(inner.height) as f64 / scale;
                                if dx > 0.0 || dy > 0.0 {
                                    let _ = window.set_size(tauri::LogicalSize::new(
                                        (width - dx).max(320.0), (height - dy).max(420.0),
                                    ));
                                }
                            }
                        }
                        window
                    }
                    Err(error) => {
                        state.0.lock().unwrap_or_else(|p| p.into_inner()).visible = false;
                        log::error!("Main WebView creation failed: {error}");
                        return;
                    }
                }
            }
        };
        let _ = handle.emit_to("main", "main-visibility", true);
        if ready {
            reveal_main(&window, first_entry_y);
        }
    });
}

pub fn hide(app: &AppHandle) {
    hide_with_timeout(app, IDLE_TIMEOUT);
}

// Explicit timeout also permits fast native lifecycle regression tests.
pub fn hide_with_timeout(app: &AppHandle, timeout: Duration) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::save_main_size(&handle);
        let state = handle.state::<UiLifecycle>();
        let generation = {
            let mut inner = state.0.lock().unwrap_or_else(|p| p.into_inner());
            inner.visible = false;
            inner.generation += 1;
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.hide();
            }
            inner.generation
        };
        let _ = handle.emit_to("main", "main-visibility", false);
        let idle_handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(timeout).await;
            let destroy_handle = idle_handle.clone();
            let _ = idle_handle.run_on_main_thread(move || {
                let state = destroy_handle.state::<UiLifecycle>();
                let mut inner = state.0.lock().unwrap_or_else(|p| p.into_inner());
                if inner.visible || inner.generation != generation { return; }
                if let Some(window) = destroy_handle.get_webview_window("main") {
                    // destroy bypasses CloseRequested, which implements the user's close-to-tray preference.
                    if window.destroy().is_ok() {
                        inner.ready = false;
                        log::info!("Released idle main WebView");
                    }
                }
            });
        });
    });
}
