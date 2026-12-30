//! Signed stable releases, independent of the configured clipboard server.

use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};

const USER_AGENT: &str = "NexClip-Tauri/2.0";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub success: bool,
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_title: String,
    pub release_notes: String,
    pub release_url: String,
    pub download_url: String,
    pub sha256: Option<String>,
    pub file_size: Option<i64>,
    pub error_message: Option<String>,
}

static LAST_CHECK: Mutex<Option<UpdateCheckResult>> = Mutex::new(None);

fn cache_result(result: &UpdateCheckResult) {
    *LAST_CHECK.lock().unwrap_or_else(|p| p.into_inner()) = Some(result.clone());
}

pub fn cached_result() -> Option<UpdateCheckResult> {
    LAST_CHECK.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

fn failure(current: &str, err: String) -> UpdateCheckResult {
    UpdateCheckResult {
        success: false,
        has_update: false,
        current_version: current.to_string(),
        latest_version: String::new(),
        release_title: String::new(),
        release_notes: String::new(),
        release_url: String::new(),
        download_url: String::new(),
        sha256: None,
        file_size: None,
        error_message: Some(err),
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Downloading,
    Ready,
    Cancelled,
    Failed,
    Installing,
    InstallFailed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub version: String,
    pub sha256: String,
    pub phase: Phase,
    pub installed_copy: bool,
    pub directory: Option<PathBuf>,
    pub downloaded: u64,
    pub total: u64,
    pub percent: u64,
    pub error: Option<String>,
}

impl DownloadProgress {
    fn matches(&self, release: &UpdateCheckResult) -> bool {
        self.version == release.latest_version
            && Some(self.sha256.as_str()) == release.sha256.as_deref()
    }

    fn publish(
        &mut self,
        app: &tauri::AppHandle,
        phase: Phase,
        downloaded: u64,
        error: Option<String>,
    ) {
        self.phase = phase;
        self.downloaded = downloaded;
        self.percent = downloaded.saturating_mul(100) / self.total;
        self.error = error;
        *DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner()) = Some(self.clone());
        let _ = app.emit("update-download-progress", &*self);
    }
}

static DOWNLOAD_STATE: Mutex<Option<DownloadProgress>> = Mutex::new(None);
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
static OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Cancel {
    automatic: bool,
    sender: tokio::sync::oneshot::Sender<()>,
}
static CANCEL: Mutex<Option<Cancel>> = Mutex::new(None);

pub fn download_state() -> Option<DownloadProgress> {
    DOWNLOAD_STATE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

pub fn cancel_download() {
    if let Some(cancel) = CANCEL.lock().unwrap_or_else(|p| p.into_inner()).take() {
        let _ = cancel.sender.send(());
    }
}

pub fn preferences_changed(enabled: bool) {
    if !enabled {
        let mut cancel = CANCEL.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(active) = cancel.take_if(|c| c.automatic) {
            let _ = active.sender.send(());
        }
    }
    WAKE.notify_one();
}

fn updates_dir() -> Result<PathBuf, String> {
    let dir = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("无法定位更新目录")?)
        .join("NexClip")
        .join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    Ok(dir)
}

fn pending_release(version: &str) -> Result<UpdateCheckResult, String> {
    cached_result()
        .filter(|r| r.has_update && r.latest_version == version)
        .ok_or_else(|| "版本信息已变化，请重新检查更新".into())
}

fn installer_name(version: &str) -> String {
    format!("NexClip_Tauri_{version}_x64-setup.exe")
}

// Keep this handle through CreateProcess so the verified file cannot be replaced.
fn verified_package(path: &Path, size: u64, expected: &str) -> Option<std::fs::File> {
    use sha2::Digest;
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::FILE_SHARE_READ;
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() == size)
    {
        return None;
    }
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .open(path)
        .ok()?;
    let mut hasher = sha2::Sha256::new();
    (std::io::copy(&mut file, &mut hasher).ok()? == size
        && format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(expected))
    .then_some(file)
}

async fn fetch_package(
    target: &Path,
    candidates: Vec<String>,
    size: u64,
    expected: &str,
    mut report: impl FnMut(u64),
) -> Result<(), String> {
    use sha2::Digest;
    use std::io::Write;
    if verified_package(target, size, expected).is_some() {
        return Ok(());
    }
    let http = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(6))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;
    let mut result = Err("更新下载失败".to_string());
    for url in candidates {
        result = async {
            let mut resp = http
                .get(url)
                .send()
                .await
                .and_then(|r| r.error_for_status())
                .map_err(|e| format!("连接失败: {e}"))?;
            if resp.content_length().is_some_and(|n| n != size) {
                return Err("安装包大小不符".into());
            }
            let mut tmp = tempfile::NamedTempFile::new_in(target.parent().ok_or("无效的更新目录")?)
                .map_err(|e| format!("创建文件失败: {e}"))?;
            let mut hasher = sha2::Sha256::new();
            let mut downloaded = 0;
            let mut last = std::time::Instant::now();
            while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断: {e}"))? {
                downloaded += chunk.len() as u64;
                if downloaded > size {
                    return Err("安装包过大".into());
                }
                hasher.update(&chunk);
                tmp.write_all(&chunk)
                    .map_err(|e| format!("写入失败: {e}"))?;
                if last.elapsed() >= Duration::from_millis(150) {
                    report(downloaded);
                    last = std::time::Instant::now();
                }
            }
            if downloaded != size || format!("{:x}", hasher.finalize()) != expected {
                return Err("安装包校验失败".into());
            }
            tmp.persist(target)
                .map_err(|e| format!("保存安装包失败: {e}"))?;
            Ok(())
        }
        .await;
        if result.is_ok() {
            break;
        }
    }
    result
}

pub async fn download_installer(
    app: &tauri::AppHandle,
    version: &str,
    automatic: bool,
) -> Result<(), String> {
    let operation = OPERATION.try_lock().map_err(|_| "正在处理更新")?;
    let release = pending_release(version)?;
    let expected = release.sha256.ok_or("缺少校验信息")?;
    let size = release
        .file_size
        .filter(|&s| s > 0)
        .ok_or("缺少安装包大小")? as u64;
    let name = installer_name(version);
    let candidates = urls(
        version,
        &name,
        &expected,
        release.download_url.starts_with(GH),
    );
    let mut progress = DownloadProgress {
        version: version.into(),
        sha256: expected.clone(),
        installed_copy: installed_copy(),
        directory: None,
        phase: Phase::Downloading,
        downloaded: 0,
        total: size,
        percent: 0,
        error: None,
    };
    let (sender, cancelled) = tokio::sync::oneshot::channel();
    *CANCEL.lock().unwrap_or_else(|p| p.into_inner()) = Some(Cancel { automatic, sender });
    if automatic && !preferences(app).0 {
        CANCEL.lock().unwrap_or_else(|p| p.into_inner()).take();
        return Ok(());
    }
    progress.publish(app, Phase::Downloading, 0, None);
    let result = tokio::select! {
        biased;
        _ = cancelled => None,
        result = async {
            let dir = updates_dir()?;
            fetch_package(&dir.join(name), candidates, size, &expected, |n| {
                progress.publish(app, Phase::Downloading, n, None);
            }).await?;
            let attempted = std::fs::read_to_string(dir.join("install-attempt")).ok().as_ref() == Some(&expected);
            progress.directory = Some(dir);
            Ok::<_, String>(attempted)
        } => Some(result),
    };
    CANCEL.lock().unwrap_or_else(|p| p.into_inner()).take();
    let outcome = match result {
        None => {
            if automatic && !preferences(app).0 {
                *DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner()) = None;
                let _ = app.emit("update-download-progress", Option::<DownloadProgress>::None);
            } else {
                progress.publish(app, Phase::Cancelled, 0, None);
            }
            Ok(())
        }
        Some(Ok(true)) => {
            progress.publish(
                app,
                Phase::InstallFailed,
                size,
                Some("上次更新未完成，请手动重试".into()),
            );
            Ok(())
        }
        Some(Ok(false)) => {
            progress.publish(app, Phase::Ready, size, None);
            Ok(())
        }
        Some(Err(e)) => {
            progress.publish(app, Phase::Failed, 0, Some(e.clone()));
            Err(e)
        }
    };
    drop(operation);
    WAKE.notify_one();
    outcome
}

fn installed_copy() -> bool {
    use winreg::{enums::*, RegKey};
    if cfg!(debug_assertions) {
        return false;
    }
    let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\NexClip Tauri",
        KEY_READ | KEY_WOW64_64KEY,
    ) else {
        return false;
    };
    let Ok(uninstall) = key.get_value::<String, _>("UninstallString") else {
        return false;
    };
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    matches_installation(&exe, &uninstall)
}

// Match the quoted uninstall path used by NSIS GetPreviousInstallLocation.
fn matches_installation(exe: &Path, uninstall: &str) -> bool {
    let Some(raw) = uninstall
        .strip_prefix('"')
        .and_then(|p| p.strip_suffix('"'))
    else {
        return false;
    };
    let path = Path::new(raw);
    if !path.is_absolute() || path.file_name() != Some("uninstall.exe".as_ref()) {
        return false;
    }
    let Ok(expected) = path.with_file_name("nexclip-tauri.exe").canonicalize() else {
        return false;
    };
    exe.canonicalize().is_ok_and(|running| running == expected)
}

fn preferences(app: &tauri::AppHandle) -> (bool, bool) {
    let state = app.state::<Arc<Mutex<crate::AppState>>>();
    let guard = state.lock().unwrap_or_else(|p| p.into_inner());
    (
        guard.settings.auto_check_update,
        guard.settings.auto_install_update,
    )
}

fn idle() -> bool {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        GetLastInputInfo(&mut info).as_bool() && GetTickCount().wrapping_sub(info.dwTime) >= 300_000
    }
}

fn can_restart(app: &tauri::AppHandle, automatic: bool) -> bool {
    if automatic && (preferences(app) != (true, true) || !idle()) {
        return false;
    }
    !crate::screenshot::in_session()
        && !crate::sync::engine::has_active_transfers()
        && !crate::ocr_engines::download_state()
            .is_some_and(|p| matches!(p.status.as_str(), "downloading" | "installing"))
        && !app.webview_windows().iter().any(|(label, w)| {
            label.starts_with("pin-")
                || label == "annotation"
                || (automatic && w.is_visible().unwrap_or(true))
        })
}

fn installer_args(automatic: bool, pid: u32) -> Vec<String> {
    let mode = if automatic { "/S" } else { "/P" };
    let mut args = vec![
        "/UPDATE".into(),
        mode.into(),
        "/R".into(),
        format!("/NEXCLIP_PID={pid}"),
    ];
    if automatic {
        args.extend(["/ARGS".into(), "--autostart".into()]);
    }
    args
}

pub fn run_installer(app: &tauri::AppHandle, version: &str, automatic: bool) -> Result<(), String> {
    let _operation = OPERATION.try_lock().map_err(|_| "正在处理更新")?;
    let release = pending_release(version)?;
    let mut progress = download_state()
        .filter(|p| {
            p.matches(&release)
                && (p.phase == Phase::Ready || (!automatic && p.phase == Phase::InstallFailed))
        })
        .ok_or("请先下载更新")?;
    if !installed_copy() {
        return Err("当前运行的是独立副本，请从发布页安装".into());
    }
    if !can_restart(app, automatic) {
        return Err("请先结束截图、标注、贴图或文件传输，再重试更新".into());
    }
    let dir = updates_dir()?;
    let path = dir.join(installer_name(version));
    let Some(_verified) = verified_package(&path, progress.total, &progress.sha256) else {
        let message = "安装前校验失败，请重新下载".to_string();
        progress.publish(app, Phase::Failed, 0, Some(message.clone()));
        return Err(message);
    };
    if !progress.matches(&pending_release(version)?) || !can_restart(app, automatic) {
        return Err("更新条件已变化，请稍后重试".into());
    }
    let attempt = dir.join("install-attempt");
    // A failed installer must never create an automatic restart loop.
    let launch = std::fs::write(&attempt, &progress.sha256).and_then(|_| {
        std::process::Command::new(&path)
            .args(installer_args(automatic, std::process::id()))
            .spawn()
    });
    if let Err(error) = launch {
        let message = format!("无法启动安装程序: {error}");
        progress.publish(
            app,
            Phase::InstallFailed,
            progress.total,
            Some(message.clone()),
        );
        return Err(message);
    }
    progress.publish(app, Phase::Installing, progress.total, None);
    crate::save_main_size(app);
    app.exit(0);
    Ok(())
}

/// 版本比较:与 C# CompareVersions 一致。>0 表示 v1 更新。
pub fn compare_versions(v1: &str, v2: &str) -> i32 {
    if v1.eq_ignore_ascii_case(v2) {
        return 0;
    }
    let p1: Vec<&str> = v1
        .split(['.', '-', '_'])
        .filter(|s| !s.is_empty())
        .collect();
    let p2: Vec<&str> = v2
        .split(['.', '-', '_'])
        .filter(|s| !s.is_empty())
        .collect();
    for i in 0..p1.len().max(p2.len()) {
        let a = p1.get(i).copied().unwrap_or("");
        let b = p2.get(i).copied().unwrap_or("");
        match (a.parse::<i64>(), b.parse::<i64>()) {
            (Ok(x), Ok(y)) => {
                if x != y {
                    return if x > y { 1 } else { -1 };
                }
            }
            _ => {
                let (la, lb) = (a.to_lowercase(), b.to_lowercase());
                if la != lb {
                    return if la > lb { 1 } else { -1 };
                }
            }
        }
    }
    0
}

/// 按完整的二级标题 `## Windows` 提取更新日志，找不到时显示全文。
fn read_platform_release_notes(body: &str) -> String {
    let mut lines = body
        .lines()
        .skip_while(|line| line.trim_end() != "## Windows");
    if lines.next().is_none() {
        let body = body.trim();
        if body.lines().any(|line| line.trim_end() == "## Android") {
            return String::new();
        }
        if body.starts_with("# NexClip ") {
            return body
                .split_once('\n')
                .map_or("", |(_, notes)| notes.trim())
                .to_string();
        }
        return body.to_string();
    }
    lines
        .take_while(|line| !line.starts_with("## "))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn windows_version(version: &str) -> bool {
    (3..=4).contains(&version.split('.').count())
        && version.split('.').all(|part| {
            !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<i64>().is_ok()
        })
}

/// Merge notes only after signature verification. Historical entries never select the installer.
fn pending_notes(release: &Value, current: &str, latest: &str) -> (usize, String) {
    let current = current.trim_start_matches(['v', 'V']);
    let mut notes = Vec::new();
    let mut append = |version, entry: &Value| {
        let body = read_platform_release_notes(entry["body"].as_str().unwrap_or_default());
        if !body.is_empty() {
            notes.push((version, body));
        }
    };
    append(latest, release);
    if let Some(history) = release["history"].as_array() {
        for entry in history {
            let Some(version) = entry["version"].as_str() else {
                continue;
            };
            if windows_version(version)
                && compare_versions(version, current) > 0
                && compare_versions(version, latest) < 0
            {
                append(version, entry);
            }
        }
    }
    notes.sort_by(|a, b| compare_versions(b.0, a.0).cmp(&0));
    notes.dedup_by(|a, b| compare_versions(a.0, b.0) == 0);
    let count = notes.len();
    if count == 1 && notes[0].0 == latest {
        return (1, notes.remove(0).1);
    }
    let markdown = notes
        .into_iter()
        .map(|(v, body)| format!("## v{v}\n\n{body}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    (count, markdown)
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())
}

fn valid_sha256(value: &str) -> Option<String> {
    let value = value.strip_prefix("sha256:").unwrap_or(value);
    (value.len() == 64 && value.bytes().all(|ch| ch.is_ascii_hexdigit()))
        .then(|| value.to_ascii_lowercase())
}

const CDN: &str = "https://update.157342.xyz/releases";
const ORIGIN: &str = "https://nexclip.157342.xyz/releases";
const GH: &str = "https://github.com/yixing233/nexclip/releases";

fn urls(version: &str, name: &str, digest: &str, github: bool) -> Vec<String> {
    let mut urls = vec![
        format!("{CDN}/{name}"),
        format!("{ORIGIN}/{name}?v={}", &digest[..12]),
        format!("{GH}/download/v{version}/{name}"),
    ];
    if github {
        urls.rotate_right(1);
    }
    urls
}

fn signed_release(envelope: &Value, current: &str, github: bool) -> Option<UpdateCheckResult> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let payload = STANDARD.decode(envelope["payload"].as_str()?).ok()?;
    let signature = STANDARD.decode(envelope["signature"].as_str()?).ok()?;
    let key = STANDARD
        .decode(include_str!("update-public.b64").trim())
        .ok()?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::RSA_PKCS1_2048_8192_SHA256, key)
        .verify(&payload, &signature)
        .ok()?;
    let release: Value = serde_json::from_slice(&payload).ok()?;
    let version = release["version"].as_str()?;
    let name = release["filename"].as_str()?;
    let digest = valid_sha256(release["sha256"].as_str()?)?;
    let size = release["size"].as_i64()?;
    if release["platform"] != "windowsTauri"
        || size <= 0
        || !windows_version(version)
        || name != installer_name(version)
    {
        return None;
    }
    let (count, release_notes) = pending_notes(&release, current, version);
    let mut release_title = format!("NexClip v{version}");
    if count > 1 {
        release_title.push_str(&format!(" · 共 {count} 个版本"));
    }
    Some(UpdateCheckResult {
        success: true,
        has_update: compare_versions(version, current.trim_start_matches(['v', 'V'])) > 0,
        current_version: current.into(),
        latest_version: version.into(),
        release_title,
        release_notes,
        release_url: format!("{GH}/tag/v{version}"),
        download_url: urls(version, name, &digest, github).remove(0),
        sha256: Some(digest),
        file_size: Some(size),
        error_message: None,
    })
}

// The preference only changes download order. Version checks never use GitHub's API.
pub async fn check(source: &str, current: &str) -> UpdateCheckResult {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let http = match http_client() {
        Ok(c) => c,
        Err(e) => return failure(current, e),
    };
    for base in [CDN, ORIGIN] {
        let Ok(mut response) = http
            .get(format!("{base}/stable-windowsTauri.json"))
            .header("Cache-Control", "no-cache")
            .send()
            .await
        else {
            continue;
        };
        if !response.status().is_success() || response.content_length().unwrap_or_default() > 262144
        {
            continue;
        }
        let mut bytes = Vec::new();
        let finished = loop {
            match response.chunk().await {
                Ok(Some(chunk)) if bytes.len() + chunk.len() <= 262144 => {
                    bytes.extend_from_slice(&chunk)
                }
                Ok(None) => break true,
                _ => break false,
            }
        };
        if !finished {
            continue;
        }
        let Ok(envelope) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if let Some(result) = signed_release(&envelope, current, source == "github") {
            cache_result(&result);
            return result;
        }
    }
    failure(current, "官方更新清单不可用或签名无效，请稍后重试".into())
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
struct Schedule {
    last: u64,
    failed: bool,
    notified: u64,
    version: String,
}

fn due(now: u64, last: u64, interval: u64) -> bool {
    last == 0 || last > now || now - last >= interval
}

pub async fn check_for_app(app: &tauri::AppHandle) -> UpdateCheckResult {
    let source = app
        .state::<Arc<Mutex<crate::AppState>>>()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .settings
        .update_source
        .clone();
    let result = check(&source, crate::VERSION).await;
    if result.success {
        let _ = app.emit("update-available", &result);
        WAKE.notify_one();
    }
    result
}

fn needs_download(phase: Option<Phase>, retry: bool) -> bool {
    phase.is_none() || (phase == Some(Phase::Failed) && retry)
}

pub async fn scheduled_checks(app: tauri::AppHandle, state: Arc<Mutex<crate::AppState>>) {
    let path = crate::settings::settings_dir().join("update-schedule.json");
    let mut s: Schedule = std::fs::read(&path)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    tokio::time::sleep(Duration::from_secs(5)).await;
    let mut startup = true;
    let mut was_enabled = true;
    loop {
        let (enabled, _) = preferences(&app);
        let now = chrono::Utc::now().timestamp() as u64;
        let interval = if s.failed {
            1800
        } else if startup {
            21600
        } else {
            43200
        };
        let resume = startup && compare_versions(&s.version, crate::VERSION) > 0;
        let mut changed = false;
        let mut retry = false;
        if enabled && (!was_enabled || resume || due(now, s.last, interval)) {
            let result = check_for_app(&app).await;
            s.last = now;
            s.failed = !result.success;
            retry = result.success;
            changed = true;
            if result.success && !result.has_update {
                s.version.clear();
            }
        }
        startup = false;
        was_enabled = enabled;
        let mut delay = 300;
        if let Some(release) = cached_result().filter(|r| r.has_update && preferences(&app).0) {
            let version = &release.latest_version;
            if &s.version != version {
                s.version = version.clone();
                s.notified = 0;
                changed = true;
            }
            let current = || download_state().filter(|p| p.matches(&release));
            if needs_download(current().map(|p| p.phase), retry) {
                if let Err(e) = download_installer(&app, version, true).await {
                    log::warn!("后台下载更新失败: {e}");
                    s.failed = true;
                    s.last = now;
                    changed = true;
                }
            }
            if let Some(p) = current().filter(|p| {
                preferences(&app).0
                    && pending_release(version).is_ok_and(|latest| p.matches(&latest))
            }) {
                if p.phase == Phase::Ready && due(now, s.notified, 86400) {
                    let detail = if p.installed_copy && preferences(&app).1 {
                        "已下载，电脑空闲时将自动更新并重启 NexClip"
                    } else {
                        "已下载，请在设置的“关于”页查看"
                    };
                    crate::notify(
                        &app,
                        &state,
                        "更新已就绪",
                        &format!("NexClip v{version} {detail}"),
                    );
                    s.notified = now;
                    changed = true;
                }
                if p.phase == Phase::Ready && p.installed_copy && preferences(&app).1 {
                    delay = 30;
                    if can_restart(&app, true) {
                        if let Err(e) = run_installer(&app, version, true) {
                            log::warn!("暂未安装更新: {e}");
                        }
                    }
                }
            }
        }
        if changed {
            if let Ok(bytes) = serde_json::to_vec(&s) {
                let _ = std::fs::write(&path, bytes);
            }
        }
        tokio::select! {
            _ = WAKE.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nsis_modes_update_in_place_and_restart_only_the_app() {
        assert_eq!(
            installer_args(true, 123),
            [
                "/UPDATE",
                "/S",
                "/R",
                "/NEXCLIP_PID=123",
                "/ARGS",
                "--autostart"
            ]
        );
        assert_eq!(
            installer_args(false, 42),
            ["/UPDATE", "/P", "/R", "/NEXCLIP_PID=42"]
        );
    }

    #[test]
    fn only_registered_binary_can_auto_install() {
        let temp = tempfile::tempdir().unwrap();
        let exe = temp.path().join("nexclip-tauri.exe");
        let other = temp.path().join("portable.exe");
        let registration = format!("\"{}\"", temp.path().join("uninstall.exe").display());
        std::fs::write(&exe, b"test").unwrap();
        std::fs::write(&other, b"test").unwrap();
        assert!(matches_installation(&exe, &registration));
        assert!(!matches_installation(&other, &registration));
        assert!(!matches_installation(&exe, "uninstall.exe"));
        assert!(!matches_installation(&exe, &format!("{registration} /S")));
    }

    #[test]
    fn retry_only_failed_downloads_and_respect_cancellation() {
        assert!(needs_download(None, false));
        assert!(!needs_download(Some(Phase::Failed), false));
        assert!(needs_download(Some(Phase::Failed), true));
        for phase in [
            Phase::Downloading,
            Phase::Cancelled,
            Phase::Installing,
            Phase::Ready,
            Phase::InstallFailed,
        ] {
            assert!(!needs_download(Some(phase), true));
        }
    }

    #[tokio::test]
    async fn fallback_verifies_then_reuses_cached_package_and_blocks_modified_files() {
        use sha2::Digest;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("setup.exe");
        let digest = format!("{:x}", sha2::Sha256::digest(b"good"));
        std::fs::write(&path, b"bad!").unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/setup.exe", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for body in ["evil", "good"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 2048];
                socket.read(&mut request).await.unwrap();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
            }
        });
        fetch_package(&path, vec![url.clone(), url], 4, &digest, |_| {})
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        fetch_package(&path, vec![], 4, &digest, |_| {})
            .await
            .unwrap();
        assert!(verified_package(&path, 3, &digest).is_none());
        let handle = verified_package(&path, 4, &digest).unwrap();
        assert!(std::fs::write(&path, b"evil").is_err());
        drop(handle);
        std::fs::write(&path, b"evil").unwrap();
        assert!(verified_package(&path, 4, &digest).is_none());
    }

    #[tokio::test]
    async fn interrupted_download_leaves_no_partial_package() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("setup.exe");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/setup.exe", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 2048];
            socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\npart")
                .await
                .unwrap();
            socket
        });
        {
            let interrupted = async {
                let _socket = server.await.unwrap();
                while std::fs::read_dir(dir.path()).unwrap().count() == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            };
            tokio::select! {
                _ = interrupted => {},
                result = fetch_package(&path, vec![url], 8, "", |_| {}) => panic!("unexpected result {result:?}"),
                _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("download never started"),
            }
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn version_compare_numeric_segments() {
        assert_eq!(compare_versions("2026.11.14", "2026.11.13"), 1);
        assert_eq!(compare_versions("2.0.0", "2.0.0"), 0);
        assert_eq!(compare_versions("V2.10.0", "v2.9.1"), 1);
        assert_eq!(compare_versions("1.0", "1.0.1"), -1);
        // 数字段 vs 字符串段:走字符串比较
        assert_eq!(compare_versions("20261112.01", "20261112.01"), 0);
        // C# 语义:"dev" 段与缺失段("")比较,"dev" 更大
        assert_eq!(compare_versions("1.0-dev", "1.0"), 1);
        assert_eq!(compare_versions("1.0", "1.0-dev"), -1);
    }

    #[test]
    fn hotfix_version_is_public_and_orders_between_patch_releases() {
        assert_eq!(crate::VERSION, env!("CARGO_PKG_VERSION").replace('+', "."));
        assert_eq!(compare_versions("2.0.3.1", "2.0.3"), 1);
        assert_eq!(compare_versions("2.0.3", "2.0.3.1"), -1);
        assert_eq!(compare_versions("2.0.3.1", "2.0.3.1"), 0);
        assert_eq!(compare_versions("2.0.3.10", "2.0.3.9"), 1);
        assert_eq!(compare_versions("2.0.4", "2.0.3.1"), 1);
        assert_eq!(compare_versions("2.0.3.1", "2.0.4"), -1);
    }

    #[test]
    fn platform_notes_extraction() {
        let body = "## Windows\r\n### 剪贴板\r\n- 修复粘贴\r\n\r\n### 托盘\r\n- 优化图标\r\n\r\n## Android\r\n- 其他改动";
        assert_eq!(
            read_platform_release_notes(body),
            "### 剪贴板\n- 修复粘贴\n\n### 托盘\n- 优化图标"
        );
        let body = "## 剪贴板\n- 修复粘贴\n\n## Windows 托盘\n- 优化图标";
        assert_eq!(read_platform_release_notes(body), body);
        assert_eq!(read_platform_release_notes("全文更新日志"), "全文更新日志");
        assert_eq!(read_platform_release_notes(""), "");
    }

    #[test]
    fn pending_notes_only_show_skipped_windows_releases_in_numeric_order() {
        let release = serde_json::json!({
            "body": "# NexClip v2.0.8\n\nLatest",
            "history": [
                {"version":"2.0.7.2","body":"Already installed"},
                {"version":"2.0.7.3","body":"## Windows\nThird\n## Android\nOther"},
                {"version":"2.0.7.10","body":"Tenth"},
                {"version":"2.0.7.3","body":"Duplicate"},
                {"version":"2.0.8","body":"Duplicate latest"},
                {"version":"2.0.9","body":"Future"},
                {"version":"20261222.02","body":"Other"},
                {"version":"2.0.7.4","body":null}
            ]
        });
        assert_eq!(
            pending_notes(&release, "v2.0.7.2", "2.0.8"),
            (
                3,
                "## v2.0.8\n\nLatest\n\n## v2.0.7.10\n\nTenth\n\n## v2.0.7.3\n\nThird".into()
            )
        );
        assert_eq!(
            pending_notes(&release, "2.0.7.10", "2.0.8"),
            (1, "Latest".into())
        );
        assert_eq!(
            pending_notes(&serde_json::json!({"body":"Legacy"}), "2.0.0", "2.0.8"),
            (1, "Legacy".into())
        );
    }

    #[test]
    fn default_download_order_uses_github_only_as_last_resort() {
        let order = urls("2.0.5", "setup.exe", &"a".repeat(64), false);
        assert!(order[0].starts_with(CDN));
        assert!(order[1].starts_with(ORIGIN));
        assert!(order[2].starts_with(GH));
    }

    #[test]
    fn signed_windows_release_and_fallbacks() {
        let mut v: Value = serde_json::from_str(include_str!("stable-test.json")).unwrap();
        let r = signed_release(&v, "2.0.4", false).unwrap();
        assert!(r.has_update && r.download_url.starts_with(CDN));
        assert!(!signed_release(&v, "2.0.5", true).unwrap().has_update);
        assert!(signed_release(&v, "2.0.4", true)
            .unwrap()
            .download_url
            .starts_with(GH));
        v["payload"] = Value::String("e30=".into());
        assert!(signed_release(&v, "2.0.4", false).is_none());
        assert!(!due(200, 100, 1800));
        assert!(due(1900, 100, 1800));
        assert!(due(100, 200, 1800));
    }

    #[test]
    fn sha256_accepts_only_complete_hex_digests() {
        assert_eq!(valid_sha256(&"AB".repeat(32)), Some("ab".repeat(32)));
        assert_eq!(
            valid_sha256(&format!("sha256:{}", "ab".repeat(32))),
            Some("ab".repeat(32))
        );
        for value in [
            "",
            "sha256:",
            "not-a-hash",
            &"g".repeat(64),
            &"a".repeat(63),
        ] {
            assert_eq!(valid_sha256(value), None);
        }
    }
}
