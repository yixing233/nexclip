//! Launch known remote control clients using the saved clipboard policy.
use crate::{settings::RemoteClipboardIsolation, AppState};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

extern "C" {
    fn nexclip_remote_probe() -> i32;
    fn nexclip_remote_self_test() -> i32;
    fn nexclip_remote_status(
        id: u32,
        request: u32,
        restricted: i32,
        message: *mut u16,
        capacity: usize,
    ) -> i32;
}

pub fn probe() -> i32 {
    unsafe { nexclip_remote_probe() }
}

pub fn self_test() -> i32 {
    unsafe { nexclip_remote_self_test() }
}

// Match RemoteRequest in remote_clipboard.cpp. Only setup can request UuAutoRun.
#[repr(u32)]
enum Request {
    Status = 0,
    Manual = 1,
    UuAutoRun = 2,
}

// Match Client in remote_clipboard.hpp. IPC accepts only these identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[repr(u32)]
pub enum RemoteClient {
    Uu = 0,
    Sunlogin = 1,
    ToDesk = 2,
}

impl RemoteClient {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Uu => "UU 远程",
            Self::Sunlogin => "向日葵",
            Self::ToDesk => "ToDesk",
        }
    }

    pub(crate) fn isolated(self, prefs: RemoteClipboardIsolation) -> bool {
        match self {
            Self::Uu => prefs.uu,
            Self::Sunlogin => prefs.sunlogin,
            Self::ToDesk => prefs.todesk,
        }
    }

}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteStatus {
    Ready,
    Missing,
    Running,
    Starting,
    Restricted,
    Unrestricted,
}

fn query(client: RemoteClient, request: Request, restricted: bool) -> Result<RemoteStatus, String> {
    let mut message = [0u16; 256];
    // The C++ entry point catches exceptions and writes at most capacity UTF-16 units.
    let status = unsafe {
        nexclip_remote_status(
            client as u32,
            request as u32,
            restricted.into(),
            message.as_mut_ptr(),
            message.len(),
        )
    };
    match status {
        0 => Ok(RemoteStatus::Ready),
        1 => Ok(RemoteStatus::Missing),
        2 => Ok(RemoteStatus::Running),
        3 => Ok(RemoteStatus::Starting),
        4 => Ok(RemoteStatus::Restricted),
        6 => Ok(RemoteStatus::Unrestricted),
        _ => {
            let len = message
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(message.len());
            if len == 0 {
                return Err(format!("检查 {} 失败（状态码 {status}）", client.name()));
            }
            Err(String::from_utf16_lossy(&message[..len]))
        }
    }
}

#[tauri::command]
pub async fn remote_clipboard_status(client: RemoteClient) -> Result<RemoteStatus, String> {
    tauri::async_runtime::spawn_blocking(move || query(client, Request::Status, false))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn launch_remote_client(
    app: AppHandle,
    client: RemoteClient,
) -> Result<RemoteStatus, String> {
    let state = app.state::<Arc<Mutex<AppState>>>();
    let prefs = state.lock().unwrap_or_else(|p| p.into_inner()).settings.remote_clipboard_isolation;
    tauri::async_runtime::spawn_blocking(move || query(client, Request::Manual, client.isolated(prefs)))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn start_uu_if_enabled(app: &AppHandle) {
    let restricted = {
        let state = app.state::<Arc<Mutex<AppState>>>();
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.settings.uu_follow_startup {
            return;
        }
        guard.settings.remote_clipboard_isolation.uu
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let client = RemoteClient::Uu;
        match query(client, Request::UuAutoRun, restricted) {
            Ok(RemoteStatus::Unrestricted | RemoteStatus::Running) if restricted => {
                crate::notify(&app, &app.state::<Arc<Mutex<AppState>>>(), "UU 剪贴板隔离未确认",
                    "请先从 UU 托盘退出主控端，再从 NexClip 设置中受限启动。");
            }
            Ok(status) => log::info!("UU 远程跟随启动检查结果: {status:?}"),
            Err(error) => {
                log::warn!("UU 远程跟随启动失败: {error}");
                crate::notify(&app, &app.state::<Arc<Mutex<AppState>>>(), "UU 远程跟随启动失败", &error);
            }
        }
        let _ = app.emit("remote-clipboard-changed", client);
    });
}

