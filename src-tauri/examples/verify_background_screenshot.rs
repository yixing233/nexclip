//! Native background regression without the user's history, sync, tray or hotkeys.
//! Run after `npm run build` with `cargo run --example verify_background_screenshot --features tauri/custom-protocol`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use nexclip_lib::screenshot;
use tauri::{Listener, Manager};

static REVEALED: AtomicUsize = AtomicUsize::new(0);
static FRAME_REQUESTS: AtomicUsize = AtomicUsize::new(0);

#[tauri::command]
fn settings_get() -> serde_json::Value {
    serde_json::json!({ "themeMode": "light", "iconLibrary": "lucide", "hotkeyScreenshot": "F1" })
}

fn wait_for(timeout: Duration, predicate: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn overlays_visible(app: &tauri::AppHandle) -> bool {
    app.webview_windows().into_iter().any(|(label, window)| {
        label.starts_with("overlay-") && window.is_visible().unwrap_or(false)
    })
}

fn verify(app: &tauri::AppHandle) -> Result<(), String> {
    for attempt in 1..=3 {
        if overlays_visible(app) || screenshot::in_session() {
            return Err("expected a fully hidden background app".into());
        }
        let requests_before = FRAME_REQUESTS.load(Ordering::SeqCst);
        let started = Instant::now();
        screenshot::begin_capture(app);
        if !wait_for(Duration::from_secs(10), || REVEALED.load(Ordering::SeqCst) == attempt) {
            return Err(format!("background capture {attempt} never revealed"));
        }
        if !screenshot::in_session() || !overlays_visible(app)
            || FRAME_REQUESTS.load(Ordering::SeqCst) <= requests_before
        {
            return Err(format!("background capture {attempt} did not display its frozen frame"));
        }
        println!("Background capture {attempt}: frame served and overlay revealed in {:?}", started.elapsed());
        screenshot::cancel(app);
        if !wait_for(Duration::from_secs(2), || !overlays_visible(app)) {
            return Err(format!("background capture {attempt} did not hide after cancel"));
        }
        std::thread::sleep(Duration::from_secs(3));
    }
    Ok(())
}

fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.nexclip.background-regression".into();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .register_uri_scheme_protocol("nexclip-frame", |_context, request| {
            match screenshot::serve_frame_request(request.uri().path()) {
                Ok(bytes) => {
                    FRAME_REQUESTS.fetch_add(1, Ordering::SeqCst);
                    tauri::http::Response::builder()
                        .header("Content-Type", "image/png")
                        .header("Access-Control-Allow-Origin", "*")
                        .header("Cache-Control", "no-store")
                        .body(bytes).unwrap()
                }
                Err(error) => {
                    eprintln!("Frame request failed: {error}");
                    tauri::http::Response::builder().status(404).body(Vec::new()).unwrap()
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings_get,
            nexclip_lib::commands::screenshot_overlay_ready,
            nexclip_lib::commands::screenshot_pending_start,
            nexclip_lib::commands::screenshot_cancel,
            nexclip_lib::commands::window_at_point,
        ])
        .setup(|app| {
            app.listen("screenshot:revealed", |_| { REVEALED.fetch_add(1, Ordering::SeqCst); });
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let result = verify(&handle);
                screenshot::cancel(&handle);
                match result {
                    Ok(()) => {
                        println!("Passed 3 native WebView2 background capture/cancel cycles");
                        handle.exit(0);
                    }
                    Err(error) => {
                        eprintln!("Native background regression failed: {error}");
                        handle.exit(1);
                    }
                }
            });
            Ok(())
        })
        .run(context)
        .expect("native background regression app failed to start");
}
