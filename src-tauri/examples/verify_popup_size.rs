//! cargo run --example verify_popup_size
//! Exercise the actual idle destroy/recreate path with hidden WebViews and temporary settings.
use nexclip_lib::{history::HistoryStore, settings, ui_lifecycle, AppState};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewUrl};

fn wait_for(mut condition: impl FnMut() -> bool) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !condition() {
        if Instant::now() > deadline {
            return Err("popup lifecycle timed out".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

fn verify(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<Mutex<AppState>>>();
    let mut expected = None;
    for cycle in 0..9 {
        if cycle == 4 {
            // The legacy file stored the outer rectangle in logical pixels.
            std::fs::write(
                settings::settings_file_path(),
                r#"{"WindowWidth":472.8,"WindowHeight":772}"#,
            )
            .unwrap();
            state.lock().unwrap().settings = settings::load_settings();
        }
        ui_lifecycle::show(app);
        wait_for(|| app.get_webview_window("main").is_some())?;
        let window = app.get_webview_window("main").unwrap();
        if cycle == 6 {
            window
                .set_size(tauri::LogicalSize::new(503.0, 641.0))
                .unwrap();
        }
        let scale = window.scale_factor().unwrap();
        let inner = window.inner_size().unwrap();
        let outer = window.outer_size().unwrap();
        println!("{cycle}: inner={inner:?} outer={outer:?} dpi scale={scale}");
        if cycle == 4 && outer != tauri::LogicalSize::new(472.8, 772.0).to_physical(scale) {
            return Err("legacy outer size changed".into());
        }
        if cycle == 0 || cycle == 4 {
            expected = Some(inner);
        } else if cycle == 6 {
            expected = Some(tauri::LogicalSize::new(503.0, 641.0).to_physical(scale));
        }
        if Some(inner) != expected {
            return Err(format!(
                "popup size drifted: expected {expected:?}, got {inner:?}"
            ));
        }
        ui_lifecycle::hide_with_timeout(app, Duration::from_millis(25));
        wait_for(|| app.get_webview_window("main").is_none())?;
        let saved = settings::load_settings();
        if !saved.window_size_is_inner {
            return Err("missing client size marker".into());
        }
        state.lock().unwrap().settings = saved;
    }
    Ok(())
}

fn main() {
    let temp = tempfile::tempdir().unwrap();
    std::env::set_var("APPDATA", temp.path());
    std::env::set_var("LOCALAPPDATA", temp.path());
    assert!(settings::settings_file_path().starts_with(temp.path()));
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.nexclip.popup-regression".into();
    let windows = &mut context.config_mut().app.windows;
    windows.retain(|w| w.label == "main");
    windows[0].url = WebviewUrl::External("about:blank".parse().unwrap());
    let state = AppState {
        settings: settings::Settings::default(),
        history: HistoryStore::open(temp.path()).unwrap(),
        sync_status: Mutex::new(String::new()),
    };
    let app = tauri::Builder::default()
        .manage(Arc::new(Mutex::new(state)))
        .manage(ui_lifecycle::UiLifecycle::default())
        .build(context)
        .unwrap();
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| verify(&handle)));
        if let Ok(Err(error)) = &result {
            eprintln!("{error}");
        }
        handle.exit(i32::from(!matches!(result, Ok(Ok(())))));
    });
    let code = app.run_return(|_, event| {
        if let tauri::RunEvent::ExitRequested {
            api, code: None, ..
        } = event
        {
            api.prevent_exit();
        }
    });
    drop(temp);
    std::process::exit(code);
}
