//! Signed stable releases, independent of the configured clipboard server.

use serde::Serialize;
use serde_json::Value;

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

static LAST_CHECK: std::sync::Mutex<Option<UpdateCheckResult>> = std::sync::Mutex::new(None);

pub fn cache_result(result: &UpdateCheckResult) {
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

// ---- 内置更新下载 ----

/// 下载进度事件载荷(前端 listen "update-download-progress")。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    /// 0-100;total 未知时为 -1
    pub percent: i32,
    pub done: bool,
    pub error: Option<String>,
}

/// 全局下载状态:None 空闲 / Some(progress) 进行中(前端可随时查询)。
static DOWNLOAD_STATE: std::sync::Mutex<Option<DownloadProgress>> = std::sync::Mutex::new(None);

/// 当前下载状态(命令查询用)。
pub fn download_state() -> Option<DownloadProgress> {
    DOWNLOAD_STATE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// 取消标记:下载循环每块检查,置位后中止并清理半成品文件。
static DOWNLOAD_CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn cancel_download() {
    DOWNLOAD_CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// 安装包落盘目录:%LOCALAPPDATA%/NexClip/updates。
fn updates_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into()))
        .join("NexClip")
        .join("updates")
}

/// 从 URL 推断文件名(取路径最后一段;空则用时间戳兜底)。
fn file_name_of(url: &str) -> String {
    let name = url
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    if name.is_empty() {
        format!("nexclip-setup-{}.exe", chrono::Utc::now().timestamp())
    } else {
        name.to_string()
    }
}

/// 流式下载安装包 → updates 目录 → SHA256 校验→ 返回落盘路径。
/// 进度通过 "update-download-progress" 事件推给前端,同时写入 DOWNLOAD_STATE。
pub async fn download_installer(
    app: tauri::AppHandle,
    url: String,
    sha256: Option<String>,
) -> Result<String, String> {
    use futures_util::StreamExt;
    use sha2::Digest;
    use tauri::Emitter;

    use std::sync::atomic::Ordering;
    static ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if ACTIVE.swap(true, Ordering::AcqRel) {
        return Err("更新正在下载".into());
    }
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            ACTIVE.store(false, Ordering::Release);
        }
    }
    let _reset = Reset;
    let release = cached_result()
        .filter(|r| r.has_update && url == r.download_url && r.sha256 == sha256)
        .ok_or("请先重新检查更新")?;
    let expected = release.sha256.ok_or("缺少校验信息")?;
    let size = release.file_size.ok_or("缺少安装包大小")? as u64;
    let candidates = urls(
        &release.latest_version,
        &file_name_of(&url),
        &expected,
        url.starts_with(GH),
    );
    let dir = updates_dir();
    let _ = std::fs::create_dir_all(&dir);
    let target = dir.join(file_name_of(&url));
    if target.is_file() {
        let reuse = verify_sha256(&target, &expected);
        if reuse {
            let p = target.to_string_lossy().into_owned();
            let _ = app.emit(
                "update-download-progress",
                DownloadProgress {
                    downloaded: 0,
                    total: None,
                    percent: 100,
                    done: true,
                    error: None,
                },
            );
            return Ok(p);
        }
        // 校验不过:视为损坏缓存,删除后重新下载
        let _ = std::fs::remove_file(&target);
    }

    DOWNLOAD_CANCEL.store(false, std::sync::atomic::Ordering::SeqCst);
    {
        let mut st = DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner());
        *st = Some(DownloadProgress {
            downloaded: 0,
            total: None,
            percent: 0,
            done: false,
            error: None,
        });
    }

    let mut result = Err("更新下载失败".to_string());
    for url in candidates {
        result = async {
            let http = reqwest::Client::builder()
                .user_agent(USER_AGENT)
                .connect_timeout(std::time::Duration::from_secs(6))
                .read_timeout(std::time::Duration::from_secs(30))
                .build()
                .map_err(|e| format!("HTTP 客户端创建失败: {e}"))?;
            let resp = http
                .get(&url)
                .timeout(std::time::Duration::from_secs(600))
                .send()
                .await
                .map_err(|e| format!("连接失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("服务器返回 {}", resp.status()));
            }
            let total = Some(size);
            if resp.content_length().is_some_and(|n| n != size) {
                return Err("安装包大小不符".into());
            }

            let tmp = target.with_extension("part");
            let mut file = std::fs::File::create(&tmp).map_err(|e| format!("创建文件失败: {e}"))?;
            let mut hasher = sha2::Sha256::new();
            let mut downloaded: u64 = 0;
            let mut last_emit = std::time::Instant::now();

            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                if DOWNLOAD_CANCEL.load(std::sync::atomic::Ordering::SeqCst) {
                    drop(file);
                    let _ = std::fs::remove_file(&tmp);
                    return Err("__cancelled__".into());
                }
                let chunk = chunk.map_err(|e| format!("下载中断: {e}"))?;
                if downloaded + chunk.len() as u64 > size {
                    return Err("安装包过大".into());
                }
                hasher.update(&chunk);
                std::io::Write::write_all(&mut file, &chunk)
                    .map_err(|e| format!("写入失败: {e}"))?;
                downloaded += chunk.len() as u64;

                // 100ms 节流的进度推送
                if last_emit.elapsed() >= std::time::Duration::from_millis(100) {
                    last_emit = std::time::Instant::now();
                    let percent = total
                        .map(|t| {
                            if t > 0 {
                                (downloaded as f64 / t as f64 * 100.0) as i32
                            } else {
                                -1
                            }
                        })
                        .unwrap_or(-1);
                    let prog = DownloadProgress {
                        downloaded,
                        total,
                        percent,
                        done: false,
                        error: None,
                    };
                    {
                        let mut st = DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner());
                        *st = Some(prog.clone());
                    }
                    let _ = app.emit("update-download-progress", &prog);
                }
            }
            std::io::Write::flush(&mut file).map_err(|e| format!("写入失败: {e}"))?;
            drop(file);

            if downloaded != size || format!("{:x}", hasher.finalize()) != expected {
                return Err("安装包完整性校验失败".into());
            }
            std::fs::rename(&tmp, &target).map_err(|e| format!("落盘失败: {e}"))?;

            Ok(target.to_string_lossy().into_owned())
        }
        .await;

        if result.is_ok() {
            break;
        }
        let _ = std::fs::remove_file(target.with_extension("part"));
        if DOWNLOAD_CANCEL.load(Ordering::SeqCst) {
            break;
        }
    }
    match result {
        Ok(path) => {
            let prog = DownloadProgress {
                downloaded: 0,
                total: None,
                percent: 100,
                done: true,
                error: None,
            };
            {
                let mut st = DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner());
                *st = Some(prog.clone());
            }
            let _ = app.emit("update-download-progress", &prog);
            Ok(path)
        }
        Err(e) => {
            let msg = if e == "__cancelled__" {
                "已取消".to_string()
            } else {
                e.clone()
            };
            let prog = DownloadProgress {
                downloaded: 0,
                total: None,
                percent: 0,
                done: true,
                error: Some(msg),
            };
            {
                let mut st = DOWNLOAD_STATE.lock().unwrap_or_else(|p| p.into_inner());
                *st = Some(prog.clone());
            }
            let _ = app.emit("update-download-progress", &prog);
            Err(e)
        }
    }
}

/// 校验文件 SHA256(小文件一次性读入;安装包 <200MB 可接受)。
fn verify_sha256(path: &std::path::Path, expect: &str) -> bool {
    use sha2::Digest;
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let actual = format!("{:x}", sha2::Sha256::digest(&bytes));
    actual.eq_ignore_ascii_case(expect)
}

/// 启动安装包(独立进程;调用方可随后自行退出应用)。
pub fn run_installer(path: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let path = std::path::Path::new(path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let directory = updates_dir().canonicalize().map_err(|e| e.to_string())?;
    if path.parent() != Some(directory.as_path())
        || !path.is_file()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("安装包不在更新缓存目录".into());
    }
    let release = cached_result()
        .filter(|r| r.has_update)
        .ok_or("请重新检查更新")?;
    if path != directory.join(file_name_of(&release.download_url))
        || !release
            .sha256
            .is_some_and(|digest| verify_sha256(&path, &digest))
    {
        return Err("安装前校验失败，请重新下载".into());
    }
    std::process::Command::new(path)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动安装程序失败: {e}"))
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
            return body.split_once('\n').map_or("", |(_, notes)| notes.trim()).to_string();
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
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()) && part.parse::<i64>().is_ok()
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
            let Some(version) = entry["version"].as_str() else { continue };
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
    let markdown = notes.into_iter().map(|(v, body)| format!("## v{v}\n\n{body}"))
        .collect::<Vec<_>>().join("\n\n");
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
        || name != format!("NexClip_Tauri_{version}_x64-setup.exe")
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

pub async fn scheduled_checks(
    app: tauri::AppHandle,
    state: std::sync::Arc<std::sync::Mutex<crate::AppState>>,
) {
    use tauri::Emitter;
    let path = crate::settings::settings_dir().join("update-schedule.json");
    let mut s: Schedule = std::fs::read(&path)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    let mut startup = true;
    loop {
        let (enabled, source) = {
            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.settings.auto_check_update,
                guard.settings.update_source.clone(),
            )
        };
        let now = chrono::Utc::now().timestamp() as u64;
        let interval = if s.failed {
            1800
        } else if startup {
            21600
        } else {
            43200
        };
        if enabled && due(now, s.last, interval) {
            let result = check(&source, crate::VERSION).await;
            s.last = now;
            s.failed = !result.success;
            if result.has_update
                && state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .settings
                    .auto_check_update
            {
                let _ = app.emit("update-available", &result);
                if s.version != result.latest_version || due(now, s.notified, 86400) {
                    crate::notify(
                        &app,
                        &state,
                        "发现新版本",
                        &format!("NexClip v{} 可用", result.latest_version),
                    );
                    s.version = result.latest_version;
                    s.notified = now;
                }
            }
            if let Ok(bytes) = serde_json::to_vec(&s) {
                let _ = std::fs::write(&path, bytes);
            }
        }
        startup = false;
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(pending_notes(&release, "v2.0.7.2", "2.0.8"),
            (3, "## v2.0.8\n\nLatest\n\n## v2.0.7.10\n\nTenth\n\n## v2.0.7.3\n\nThird".into()));
        assert_eq!(pending_notes(&release, "2.0.7.10", "2.0.8"), (1, "Latest".into()));
        assert_eq!(pending_notes(&serde_json::json!({"body":"Legacy"}), "2.0.0", "2.0.8"), (1, "Legacy".into()));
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
