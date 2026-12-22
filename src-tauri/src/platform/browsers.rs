//! Link toast actions. Only Windows web clients are selectable from the WebView.
use std::path::{Path, PathBuf};
use std::process::Command;
use winreg::{enums::*, RegKey};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Browser {
    id: String,
    name: String,
    is_default: bool,
    icon: Option<String>,
    #[serde(skip)]
    executable: PathBuf,
    #[serde(skip)]
    quark_cloud: bool,
}

// Keep the executable only. Never interpolate a URL into a registry command line.
fn executable(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    let raw = if let Some(quoted) = command.strip_prefix('"') {
        quoted.split_once('"')?.0
    } else {
        let end = command.to_ascii_lowercase().find(".exe")? + 4;
        if !command[end..].is_empty() && !command[end..].starts_with(char::is_whitespace) {
            return None;
        }
        &command[..end]
    };
    let path = Path::new(raw);
    if !path.is_absolute()
        || raw.starts_with(['\\', '/'])
        || !path.extension()?.eq_ignore_ascii_case("exe")
        || path.file_name()?.eq_ignore_ascii_case("iexplore.exe")
    {
        return None;
    }
    Some(path.to_owned())
}

fn read(key: &RegKey, subkey: &str, value: &str) -> Option<String> {
    key.open_subkey(subkey).ok()?.get_value(value).ok()
}

fn registered_client(client: RegKey, default: &str) -> Option<Browser> {
    let prog_id = read(&client, r"Capabilities\URLAssociations", "https")?;
    let handler = read(
        &RegKey::predef(HKEY_CLASSES_ROOT),
        &format!(r"{prog_id}\shell\open\command"),
        "",
    )?;
    let path = executable(&handler)?;
    let start = executable(&read(&client, r"shell\open\command", "")?)?;
    if !path.as_os_str().eq_ignore_ascii_case(&start) || !path.is_file() {
        return None;
    }
    let name = client
        .get_value::<String, _>("")
        .ok()
        .filter(|name| !name.trim().is_empty() && !name.starts_with('@'))
        .unwrap_or_else(|| {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    Some(Browser {
        id: crate::clipboard::hash::hash_bytes(path.to_str()?.to_lowercase().as_bytes()),
        name,
        is_default: prog_id.eq_ignore_ascii_case(default),
        icon: None,
        // Quark's cloud client shares the executable and registers its own launch mode.
        quark_cloud: path.file_name()?.eq_ignore_ascii_case("quark.exe")
            && handler
                .split_ascii_whitespace()
                .any(|s| s == "--brand-clouddrive"),
        executable: path,
    })
}

fn installed() -> Vec<Browser> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE);
    let default = read(
        &user,
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
        "ProgId",
    )
    .unwrap_or_default();
    let mut browsers: Vec<Browser> = Vec::new();
    for root in [&user, &machine] {
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let Ok(clients) =
                root.open_subkey_with_flags(r"Software\Clients\StartMenuInternet", KEY_READ | view)
            else {
                continue;
            };
            for key in clients.enum_keys().flatten() {
                let Ok(client) = clients.open_subkey_with_flags(key, KEY_READ | view) else {
                    continue;
                };
                let Some(browser) = registered_client(client, &default) else {
                    continue;
                };
                if let Some(existing) = browsers.iter_mut().find(|b| b.id == browser.id) {
                    existing.is_default |= browser.is_default;
                } else {
                    browsers.push(browser);
                }
            }
        }
    }
    browsers.sort_by_key(|b| (!b.is_default, b.name.to_lowercase()));
    browsers
}

fn with_icons() -> Vec<Browser> {
    let mut browsers = installed();
    for browser in &mut browsers {
        browser.icon = browser
            .executable
            .to_str()
            .and_then(super::app_icon::get_or_create);
    }
    browsers
}

#[tauri::command]
pub async fn list_link_browsers() -> Result<Vec<Browser>, String> {
    tauri::async_runtime::spawn_blocking(with_icons)
        .await
        .map_err(|e| e.to_string())
}

fn link_for_card(
    card: Option<&(u64, crate::smart::SmartActionSpec)>,
    revision: u64,
) -> Option<reqwest::Url> {
    let (current, action) = card?;
    if *current != revision || action.kind != "open_url" {
        return None;
    }
    crate::smart::parse_web_link(&action.arg)
}

#[tauri::command]
pub async fn open_link_in_browser(browser_id: String, revision: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let browser = installed()
            .into_iter()
            .find(|b| b.id == browser_id)
            .ok_or("浏览器已不可用，请选择其他浏览器")?;
        // The URL comes from this specific toast, never from a later clipboard read.
        let url = link_for_card(
            crate::LAST_SMART_ACTION
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref(),
            revision,
        )
        .ok_or("链接卡片已失效")?;
        let mut command = Command::new(&browser.executable);
        if browser.quark_cloud {
            command.arg("--brand-clouddrive");
        }
        command
            .arg(url.as_str())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法启动 {}，{e}", browser.name))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_arguments_are_not_executed() {
        for command in [
            r#""D:\Web Apps\App.exe" --flag "%1""#,
            r"D:\Web Apps\App.exe --flag",
        ] {
            assert_eq!(
                executable(command).unwrap(),
                Path::new(r"D:\Web Apps\App.exe")
            );
        }
        for command in [
            r"app.exe %1",
            r"\\host\app.exe",
            r"C:\x.exe.cmd",
            r"C:\iexplore.exe",
            r#""C:\x.exe"#,
        ] {
            assert!(executable(command).is_none());
        }
    }

    #[test]
    fn only_current_web_link_is_accepted() {
        let mut card = (
            17,
            crate::smart::SmartActionSpec {
                kind: "open_url".into(),
                arg: "https://example.org/?a=1&b=2#top".into(),
            },
        );
        assert_eq!(link_for_card(Some(&card), 17).unwrap().as_str(), card.1.arg);
        assert!(link_for_card(Some(&card), 18).is_none());
        assert!(link_for_card(None, 17).is_none());
        card.1.kind = "copy_text".into();
        assert!(link_for_card(Some(&card), 17).is_none());
        card.1.kind = "open_url".into();
        card.1.arg = "file:///C:/test.exe".into();
        assert!(link_for_card(Some(&card), 17).is_none());
    }

    #[test]
    fn local_clients_are_unique_and_launch_paths_stay_native() {
        let browsers = with_icons();
        for (i, browser) in browsers.iter().enumerate() {
            println!(
                "{} default={} icon={}",
                browser.name,
                browser.is_default,
                browser.icon.is_some()
            );
            assert!(browser.executable.is_file());
            assert!(browsers[..i].iter().all(|b| b.id != browser.id));
            assert!(serde_json::to_value(browser)
                .unwrap()
                .get("executable")
                .is_none());
        }
    }
}
