// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The child must test its inherited desktop before Tauri, single-instance
    // activation, or opening the user's history database.
    use nexclip_lib::platform::remote_clipboard;
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|s| s.to_str())
    {
        Some("--nexclip-remote-probe" | "--nexclip-uu-probe") => {
            std::process::exit(remote_clipboard::probe())
        }
        Some("--nexclip-remote-self-test" | "--nexclip-uu-self-test") => {
            std::process::exit(remote_clipboard::self_test())
        }
        Some("--nexclip-clipboard-read") => {
            let rich_text = std::env::args_os()
                .nth(2)
                .and_then(|value| value.to_str().map(|value| value == "1"))
                .unwrap_or(true);
            std::process::exit(nexclip_lib::platform::monitor::run_clipboard_helper(
                rich_text,
            ));
        }
        Some("--nexclip-clipboard-clear") => {
            let expected_seq = if std::env::args_os().nth(3).is_none() {
                std::env::args_os()
                    .nth(2)
                    .and_then(|value| value.to_str().and_then(|value| value.parse::<u32>().ok()))
                    .filter(|sequence| *sequence != 0)
                    .unwrap_or(0)
            } else {
                0
            };
            std::process::exit(nexclip_lib::platform::writer::run_clipboard_clear_helper(
                expected_seq,
            ));
        }
        _ => {}
    }
    nexclip_lib::run()
}
