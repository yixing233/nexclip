//! 文件传输接收端：支持局域网直传与服务器 relay。
//!
//! 最小 HTTP/1.1 协议(与 Android 端共用):
//! - `POST /transfer/{offerId}`
//! - 必填请求头: `Content-Length`、`X-Content-Sha256`
//! - 元数据请求头: `X-File-Name`、`X-File-Size`、`X-Device-Id`、`X-Device-Name`
//!   (中文值使用 UTF-8 percent-encoding)
//!
//! 文件以流式方式写入 `Downloads/NexClipTransfers`，仅接受已确认的 offer，校验长度与 SHA-256 后再
//! 原子重命名为最终文件，避免异常中断留下看似完整的文件。
//! 默认传输通过服务器 relay 完成，接收端在后台 GET 文件流并使用相同的落盘校验流程。

use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::api::{self, FileOffer, FileTransferInfo};
use crate::AppState;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const IO_BUFFER_BYTES: usize = 256 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(60);

/// 接收完成回调: 参数是已经写入 transfer_files 缓存所需的文件元数据。
pub type TransferReceived = Arc<dyn Fn(FileTransferInfo) + Send + Sync + 'static>;

static LOCAL_PORT: Mutex<Option<u16>> = Mutex::new(None);
static OFFERS: OnceLock<Mutex<HashMap<String, FileOffer>>> = OnceLock::new();
static ACTIVE_OFFERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn offers() -> &'static Mutex<HashMap<String, FileOffer>> {
    OFFERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_offers() -> &'static Mutex<HashSet<String>> {
    ACTIVE_OFFERS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub(crate) fn has_active_offers() -> bool {
    !active_offers().lock().unwrap_or_else(|p| p.into_inner()).is_empty()
}

struct OfferClaim {
    offer_id: String,
}

impl OfferClaim {
    fn acquire(offer_id: &str) -> Result<Self, RequestFailure> {
        let mut active = active_offers()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !active.insert(offer_id.to_string()) {
            return Err(RequestFailure {
                status: 409,
                message: "该文件 offer 正在传输中".into(),
            });
        }
        Ok(Self { offer_id: offer_id.to_string() })
    }
}

impl Drop for OfferClaim {
    fn drop(&mut self) {
        active_offers()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.offer_id);
    }
}

/// 校验服务端推送的文件 offer 元数据。
pub fn validate_offer(offer: &FileOffer) -> bool {
    let offer_id = offer.offer_id.trim();
    if offer_id.is_empty()
        || offer_id.len() > 256
        || offer_id.contains(['/', '\\'])
        || offer_id.chars().any(char::is_control)
    {
        return false;
    }
    if offer.file_name.trim().is_empty() || offer.size < 0 {
        return false;
    }
    let hash = offer.sha256.trim().to_ascii_lowercase();
    valid_sha256(&hash)
}

/// 接收端登记服务端推送的 FileTransferOffer；后续 POST /transfer/{offerId} 按此校验。
pub fn register_offer(offer: FileOffer) -> bool {
    if !validate_offer(&offer) {
        return false;
    }
    let mut guard = offers().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.len() >= 256 {
        guard.clear();
    }
    guard.insert(offer.offer_id.clone(), offer);
    true
}

fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn unregister_offer(offer_id: &str) -> Option<FileOffer> {
    offers()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(offer_id)
}

/// 本机局域网接收服务。绑定同步完成，监听任务交给 Tauri 异步运行时启动。
pub struct LocalTransferServer {
    listener: std::net::TcpListener,
    port: u16,
}

impl LocalTransferServer {
    /// 监听 `0.0.0.0` 的临时空闲端口。
    pub fn bind() -> io::Result<Self> {
        Self::bind_addr("0.0.0.0:0")
    }

    pub fn bind_addr(addr: &str) -> io::Result<Self> {
        let listener = std::net::TcpListener::bind(addr)?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        Ok(Self { listener, port })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// 启动接收循环。必须在 Tauri 运行时上下文中调用。
    pub fn spawn(self, on_received: TransferReceived) {
        let listener = self.listener;
        let destination = transfer_download_dir();
        tauri::async_runtime::spawn(async move {
            let listener = match TcpListener::from_std(listener) {
                Ok(listener) => listener,
                Err(error) => {
                    log::error!("P2P 接收服务启动失败: {error}");
                    return;
                }
            };
            serve_with_dir(listener, destination, on_received).await;
        });
    }
}

/// 确保进程内接收服务已启动，返回监听端口。
pub fn ensure_started(app: AppHandle, state: Arc<Mutex<AppState>>) -> Option<u16> {
    let mut current = LOCAL_PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(port) = *current {
        return Some(port);
    }
    let server = match LocalTransferServer::bind() {
        Ok(server) => server,
        Err(error) => {
            log::warn!("P2P 接收端口绑定失败: {error}");
            return None;
        }
    };
    let port = server.port();
    let on_received: TransferReceived = Arc::new(move |file| {
        publish_received_file(&app, &state, file);
    });
    server.spawn(on_received);
    *current = Some(port);
    log::info!("P2P 文件接收服务已启动: 0.0.0.0:{port}");
    Some(port)
}

pub fn local_port() -> Option<u16> {
    *LOCAL_PORT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn publish_received_file(
    app: &AppHandle,
    state: &Arc<Mutex<AppState>>,
    file: FileTransferInfo,
) {
    let value = match serde_json::to_value(&file) {
        Ok(value) => value,
        Err(error) => {
            log::warn!("传输文件记录序列化失败: {error}");
            return;
        }
    };
    let cached = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .history
        .cache_transfer_file(&file.file_id, &value);
    if let Err(error) = cached {
        log::warn!("传输文件记录缓存失败: {error}");
    }
    let _ = app.emit("file-transferred", value);
}

/// 默认落盘目录: `Downloads/NexClipTransfers`。
pub fn transfer_download_dir() -> PathBuf {
    let downloads = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .map(|profile| profile.join("Downloads"))
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Downloads"))
        })
        .unwrap_or_else(std::env::temp_dir);
    downloads.join("NexClipTransfers")
}

/// 在后台通过服务器中继接收已接受的文件 offer。
pub fn start_relay_receive(
    app: AppHandle,
    state: Arc<Mutex<AppState>>,
    server_url: String,
    token: String,
    device_id: String,
    offer: FileOffer,
) {
    let offer_id = offer.offer_id.clone();
    let transfer_id = format!("receive:{offer_id}");
    let control = crate::sync::engine::begin_transfer(&transfer_id);
    crate::sync::engine::set_transfer_offer(&transfer_id, &offer_id, Some(&device_id));
    tauri::async_runtime::spawn(async move {
        let result = receive_relay_offer(
            &app,
            &state,
            &server_url,
            &token,
            &device_id,
            &offer,
            control.clone(),
        )
        .await;
        if let Err(error) = result {
            let cancelled = control.is_cancelled() || error == "传输已取消";
            if cancelled {
                let _ = api::cancel_file_offer(
                    &server_url,
                    &token,
                    &device_id,
                    &offer_id,
                    Some(&device_id),
                )
                .await;
                emit_transfer_progress(
                    &app,
                    &transfer_id,
                    &offer.file_name,
                    0,
                    offer.size.max(0) as u64,
                    0,
                    "cancelled",
                    None,
                );
            } else {
                let _ = api::fail_file_offer(
                    &server_url,
                    &token,
                    &device_id,
                    &offer_id,
                    &device_id,
                    &error,
                )
                .await;
                emit_transfer_progress(
                    &app,
                    &transfer_id,
                    &offer.file_name,
                    0,
                    offer.size.max(0) as u64,
                    0,
                    "error",
                    Some(&error),
                );
                log::warn!("服务器中继文件接收失败({offer_id}): {error}");
            }
        }
        crate::sync::engine::end_transfer(&transfer_id);
    });
}

fn emit_transfer_progress(
    app: &AppHandle,
    transfer_id: &str,
    file_name: &str,
    received_bytes: u64,
    total_bytes: u64,
    bytes_per_second: u64,
    status: &str,
    error: Option<&str>,
) {
    let percent = if total_bytes == 0 {
        100
    } else {
        received_bytes.saturating_mul(100).checked_div(total_bytes).unwrap_or(0).min(100)
    };
    let mut value = json!({
        "transferId": transfer_id,
        "fileName": file_name,
        "receivedBytes": received_bytes,
        "sentBytes": received_bytes,
        "totalBytes": total_bytes,
        "percent": percent,
        "bytesPerSecond": bytes_per_second,
        "direction": "receive",
        "status": status,
    });
    if let Some(error) = error {
        value["error"] = json!(error);
    }
    let _ = app.emit("transfer-progress", value);
}

async fn receive_relay_offer(
    app: &AppHandle,
    state: &Arc<Mutex<AppState>>,
    server_url: &str,
    token: &str,
    device_id: &str,
    offer: &FileOffer,
    control: crate::sync::engine::TransferControl,
) -> Result<(), String> {
    if !validate_offer(offer) {
        return Err("文件 offer 无效".into());
    }
    let offer_id = offer.offer_id.trim();
    let _claim = OfferClaim::acquire(offer_id).map_err(|failure| failure.message)?;
    let expected_size = u64::try_from(offer.size)
        .map_err(|_| "文件大小无效".to_string())?;
    let expected_hash = offer.sha256.trim().to_ascii_lowercase();
    let file_id = if offer.file_id.trim().is_empty() {
        offer_id
    } else {
        offer.file_id.trim()
    };

    let response = api::get_relay_stream(
        server_url,
        token,
        device_id,
        offer_id,
        device_id,
        file_id,
        &expected_hash,
    )
    .await
    .map_err(|error| error.to_string())?;
    validate_relay_response(&response, file_id, expected_size, &expected_hash)?;

    let destination = transfer_download_dir();
    std::fs::create_dir_all(&destination)
        .map_err(|error| format!("创建接收目录失败: {error}"))?;
    let file_name = sanitize_file_name(&offer.file_name);
    let temporary_path = destination.join(format!(
        ".nexclip-{}.part",
        uuid::Uuid::new_v4().simple()
    ));
    let mut partial = PartialFile::new(temporary_path.clone());
    let mut file = std::fs::File::create(&temporary_path)
        .map_err(|error| format!("创建临时文件失败: {error}"))?;

    let mut hasher = Sha256::new();
    let mut written = 0u64;
    let started_at = Instant::now();
    let mut last_progress_at = started_at - Duration::from_secs(1);
    let mut last_progress_bytes = 0u64;
    emit_transfer_progress(
        app,
        offer_id,
        &offer.file_name,
        0,
        expected_size,
        0,
        "running",
        None,
    );
    let mut stream = response.bytes_stream();
    while let Some(chunk) = tokio::select! {
        _ = control.wait_cancelled() => return Err("传输已取消".into()),
        chunk = stream.next() => chunk,
    } {
        let chunk = chunk.map_err(|error| format!("读取中继文件流失败: {error}"))?;
        if chunk.is_empty() {
            continue;
        }
        let next = written
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| "接收文件大小溢出".to_string())?;
        if next > expected_size {
            return Err("中继文件流超过 offer 声明的大小".into());
        }
        file.write_all(&chunk)
            .map_err(|error| format!("写入临时文件失败: {error}"))?;
        hasher.update(&chunk);
        written = next;
        let elapsed = started_at.elapsed();
        if written == expected_size
            || written.saturating_sub(last_progress_bytes) >= 512 * 1024
            || last_progress_at.elapsed() >= Duration::from_millis(100)
        {
            let bytes_per_second = if elapsed.as_secs_f64() > 0.0 {
                (written as f64 / elapsed.as_secs_f64()) as u64
            } else {
                0
            };
            emit_transfer_progress(
                app,
                offer_id,
                &offer.file_name,
                written,
                expected_size,
                bytes_per_second,
                "running",
                None,
            );
            last_progress_at = Instant::now();
            last_progress_bytes = written;
        }
    }
    file.flush()
        .map_err(|error| format!("刷新临时文件失败: {error}"))?;
    drop(file);

    if written != expected_size {
        return Err(format!(
            "文件长度不一致: 期望 {expected_size}，实际 {written}"
        ));
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if actual_hash != expected_hash {
        return Err(format!(
            "sha256 校验失败: 期望 {expected_hash}，实际 {actual_hash}"
        ));
    }

    let final_path = unique_destination(&destination, &file_name);
    std::fs::rename(&temporary_path, &final_path)
        .map_err(|error| format!("保存接收文件失败: {error}"))?;
    partial.disarm();
    let final_name = final_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or(file_name);
    let size = i64::try_from(written).map_err(|_| "文件过大".to_string())?;
    let info = FileTransferInfo {
        file_id: file_id.to_string(),
        file_name: final_name,
        size,
        content_hash: actual_hash,
        device_id: offer.device_id.clone(),
        device_name: offer.device_name.clone(),
        created_at: Some(
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ),
        download_url: final_path.to_string_lossy().into_owned(),
        offer_id: offer.offer_id.clone(),
    };

    if let Err(error) = api::complete_file_offer(
        server_url,
        token,
        device_id,
        &offer.offer_id,
        device_id,
    )
    .await
    {
        let _ = std::fs::remove_file(&final_path);
        return Err(format!("文件 offer 完成回报失败 {}: {error}", offer.offer_id));
    }
    let elapsed = started_at.elapsed();
    let bytes_per_second = if elapsed.as_secs_f64() > 0.0 {
        (written as f64 / elapsed.as_secs_f64()) as u64
    } else {
        0
    };
    emit_transfer_progress(
        app,
        offer_id,
        &offer.file_name,
        written,
        expected_size,
        bytes_per_second,
        "completed",
        None,
    );
    publish_received_file(app, state, info);
    Ok(())
}

fn validate_relay_response(
    response: &reqwest::Response,
    file_id: &str,
    expected_size: u64,
    expected_hash: &str,
) -> Result<(), String> {
    let headers = response.headers();
    if let Some(value) = headers.get("content-length") {
        let content_length = value
            .to_str()
            .map_err(|_| "中继响应 Content-Length 无效".to_string())?
            .trim()
            .parse::<u64>()
            .map_err(|_| "中继响应 Content-Length 无效".to_string())?;
        if content_length != expected_size {
            return Err(format!(
                "中继响应长度不一致: 期望 {expected_size}，实际 {content_length}"
            ));
        }
    }
    if let Some(value) = headers.get("x-file-id") {
        let response_file_id = value
            .to_str()
            .map_err(|_| "中继响应 X-File-Id 无效".to_string())?
            .trim();
        if response_file_id != file_id {
            return Err(format!(
                "中继响应 fileId 不一致: 期望 {file_id}，实际 {response_file_id}"
            ));
        }
    }
    if let Some(value) = headers.get("x-content-sha256") {
        let response_hash = value
            .to_str()
            .map_err(|_| "中继响应 X-Content-Sha256 无效".to_string())?
            .trim()
            .to_ascii_lowercase();
        if !valid_sha256(&response_hash) || response_hash != expected_hash {
            return Err(format!(
                "中继响应 sha256 不一致: 期望 {expected_hash}，实际 {response_hash}"
            ));
        }
    }
    Ok(())
}

/// 接收循环(独立测试可指定落盘目录)。
pub async fn serve_with_dir(
    listener: TcpListener,
    destination: PathBuf,
    on_received: TransferReceived,
) {
    loop {
        match listener.accept().await {
            Ok((stream, _peer)) => {
                let destination = destination.clone();
                let on_received = Arc::clone(&on_received);
                tokio::spawn(async move {
                    if let Err(error) = handle_connection(stream, destination, on_received).await
                    {
                        log::debug!("P2P 文件连接已结束: {error}");
                    }
                });
            }
            Err(error) => {
                log::warn!("P2P 接收服务 accept 失败: {error}");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

struct ParsedHead {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

struct RequestFailure {
    status: u16,
    message: String,
}

impl RequestFailure {
    fn bad_request(message: impl Into<String>) -> Self {
        Self { status: 400, message: message.into() }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self { status: 500, message: message.into() }
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    destination: PathBuf,
    on_received: TransferReceived,
) -> io::Result<()> {
    let (head_bytes, prefix) = match read_request_head(&mut stream).await {
        Ok(value) => value,
        Err(error) => {
            let _ = respond_json(
                &mut stream,
                400,
                &json!({ "error": format!("读取请求头失败: {error}") }),
            )
            .await;
            return Ok(());
        }
    };
    let head = match parse_head(&head_bytes) {
        Ok(head) => head,
        Err(failure) => {
            respond_json(&mut stream, failure.status, &json!({ "error": failure.message }))
                .await?;
            return Ok(());
        }
    };

    match receive_transfer(&mut stream, &destination, &head, prefix).await {
        Ok(info) => {
            on_received(info.clone());
            respond_json(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "offerId": info.file_id,
                    "fileId": info.file_id,
                    "fileName": info.file_name,
                    "size": info.size,
                    "sha256": info.content_hash,
                    "path": info.download_url,
                }),
            )
            .await?;
        }
        Err(failure) => {
            respond_json(
                &mut stream,
                failure.status,
                &json!({ "error": failure.message }),
            )
            .await?;
        }
    }
    Ok(())
}

async fn receive_transfer(
    stream: &mut TcpStream,
    destination: &Path,
    head: &ParsedHead,
    prefix: Vec<u8>,
) -> Result<FileTransferInfo, RequestFailure> {
    if head.method != "POST" {
        return Err(RequestFailure {
            status: 405,
            message: "仅支持 POST /transfer/{offerId}".into(),
        });
    }
    let path = head.target.split('?').next().unwrap_or(&head.target);
    let raw_offer_id = path
        .strip_prefix("/transfer/")
        .ok_or_else(|| RequestFailure { status: 404, message: "未知的传输路径".into() })?;
    let offer_id = percent_decode(raw_offer_id)
        .filter(|value| !value.is_empty())
        .filter(|value| !value.contains(['/', '\\']) && !value.chars().any(char::is_control))
        .ok_or_else(|| RequestFailure::bad_request("offerId 无效"))?;
    let registered = offers()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&offer_id)
        .cloned();
    if registered.is_none() {
        return Err(RequestFailure {
            status: 403,
            message: "文件 offer 尚未被接受或已过期".into(),
        });
    }
    let _claim = OfferClaim::acquire(&offer_id)?;

    if head
        .headers
        .get("transfer-encoding")
        .map(|value| value.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
    {
        return Err(RequestFailure::bad_request("不支持 chunked 请求体"));
    }
    let content_length = header_u64(head.headers.get("content-length"))
        .ok_or_else(|| RequestFailure::bad_request("缺少有效的 Content-Length"))?;
    if let Some(offer) = registered.as_ref() {
        if offer.size >= 0 && content_length != offer.size as u64 {
            return Err(RequestFailure::bad_request("Content-Length 与 offer 不一致"));
        }
    }
    if let Some(declared_size) = header_u64(head.headers.get("x-file-size")) {
        if declared_size != content_length {
            return Err(RequestFailure::bad_request("Content-Length 与 X-File-Size 不一致"));
        }
    }

    let expected_hash = head
        .headers
        .get("x-content-sha256")
        .or_else(|| head.headers.get("x-file-sha256"))
        .or_else(|| head.headers.get("x-sha256"))
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| RequestFailure::bad_request("缺少有效的 X-Content-Sha256"))?;
    if let Some(offer) = registered.as_ref() {
        let offer_hash = offer.sha256.trim().to_ascii_lowercase();
        if !offer_hash.is_empty() && expected_hash != offer_hash {
            return Err(RequestFailure::bad_request("sha256 与 offer 不一致"));
        }
    }

    let header_file_name = head
        .headers
        .get("x-file-name")
        .or_else(|| head.headers.get("x-filename"))
        .and_then(|value| percent_decode(value))
        .unwrap_or_else(|| format!("offer-{offer_id}.bin"));
    let file_name = registered
        .as_ref()
        .map(|offer| offer.file_name.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or(header_file_name);
    let file_name = sanitize_file_name(&file_name);
    let device_id = head
        .headers
        .get("x-device-id")
        .or_else(|| head.headers.get("x-sender-device-id"))
        .and_then(|value| percent_decode(value))
        .or_else(|| registered.as_ref().map(|offer| offer.device_id.clone()))
        .unwrap_or_default();
    let device_name = head
        .headers
        .get("x-device-name")
        .or_else(|| head.headers.get("x-sender-device-name"))
        .and_then(|value| percent_decode(value))
        .or_else(|| registered.as_ref().and_then(|offer| offer.device_name.clone()))
        .filter(|value| !value.trim().is_empty());

    std::fs::create_dir_all(destination)
        .map_err(|error| RequestFailure::internal(format!("创建接收目录失败: {error}")))?;
    let temporary_path = destination.join(format!(
        ".nexclip-{}.part",
        uuid::Uuid::new_v4().simple()
    ));
    let mut partial = PartialFile::new(temporary_path.clone());
    let mut file = std::fs::File::create(&temporary_path)
        .map_err(|error| RequestFailure::internal(format!("创建临时文件失败: {error}")))?;

    let mut hasher = Sha256::new();
    let mut written = 0u64;
    if !prefix.is_empty() {
        if prefix.len() as u64 > content_length {
            return Err(RequestFailure::bad_request("请求体超过 Content-Length"));
        }
        file.write_all(&prefix)
            .map_err(|error| RequestFailure::internal(format!("写入文件失败: {error}")))?;
        hasher.update(&prefix);
        written = prefix.len() as u64;
    }

    let mut remaining = content_length - written;
    let mut buffer = vec![0u8; IO_BUFFER_BYTES];
    while remaining > 0 {
        let want = remaining.min(buffer.len() as u64) as usize;
        let read = stream
            .read(&mut buffer[..want])
            .await
            .map_err(|error| RequestFailure::bad_request(format!("读取请求体失败: {error}")))?;
        if read == 0 {
            return Err(RequestFailure::bad_request("请求体提前结束"));
        }
        file.write_all(&buffer[..read])
            .map_err(|error| RequestFailure::internal(format!("写入文件失败: {error}")))?;
        hasher.update(&buffer[..read]);
        written += read as u64;
        remaining -= read as u64;
    }
    file.flush()
        .map_err(|error| RequestFailure::internal(format!("刷新临时文件失败: {error}")))?;
    drop(file);

    if written != content_length {
        return Err(RequestFailure {
            status: 422,
            message: format!("文件长度不一致: 期望 {content_length}，实际 {written}"),
        });
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if actual_hash != expected_hash {
        return Err(RequestFailure {
            status: 422,
            message: format!("sha256 校验失败: 期望 {expected_hash}，实际 {actual_hash}"),
        });
    }

    let final_path = unique_destination(destination, &file_name);
    std::fs::rename(&temporary_path, &final_path)
        .map_err(|error| RequestFailure::internal(format!("保存接收文件失败: {error}")))?;
    partial.disarm();
    let final_name = final_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or(file_name);
    let size = i64::try_from(written)
        .map_err(|_| RequestFailure { status: 413, message: "文件过大".into() })?;
    let file_id = registered
        .as_ref()
        .map(|offer| offer.file_id.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| offer_id.clone());
    unregister_offer(&offer_id);
    Ok(FileTransferInfo {
        file_id,
        file_name: final_name,
        size,
        content_hash: actual_hash,
        device_id,
        device_name,
        created_at: Some(
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ),
        download_url: final_path.to_string_lossy().into_owned(),
        offer_id: offer_id.clone(),
    })
}

struct PartialFile {
    path: PathBuf,
    armed: bool,
}

impl PartialFile {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

async fn read_request_head(stream: &mut TcpStream) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let deadline = tokio::time::Instant::now() + HEADER_TIMEOUT;
    loop {
        if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let head = buffer[..position + 4].to_vec();
            let prefix = buffer[position + 4..].to_vec();
            return Ok((head, prefix));
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "请求头过大"));
        }
        let read = tokio::time::timeout_at(deadline, stream.read(&mut chunk))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "读取请求头超时"))??;
        if read == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "连接提前关闭"));
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn parse_head(bytes: &[u8]) -> Result<ParsedHead, RequestFailure> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| RequestFailure::bad_request("请求头不是有效的 UTF-8"))?;
    let mut lines = text.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| RequestFailure::bad_request("缺少请求行"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| RequestFailure::bad_request("缺少 HTTP 方法"))?
        .to_string();
    let target = parts
        .next()
        .ok_or_else(|| RequestFailure::bad_request("缺少请求路径"))?
        .to_string();
    let _version = parts
        .next()
        .ok_or_else(|| RequestFailure::bad_request("缺少 HTTP 版本"))?;

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(RequestFailure::bad_request("请求头格式无效"));
        };
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
    }
    Ok(ParsedHead { method, target, headers })
}

fn header_u64(value: Option<&String>) -> Option<u64> {
    value?.trim().parse::<u64>().ok()
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1])?;
            let low = hex_value(bytes[index + 2])?;
            output.push((high << 4) | low);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn sanitize_file_name(file_name: &str) -> String {
    let raw = Path::new(file_name.trim())
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = raw
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '_'
            } else {
                character
            }
        })
        .take(180)
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return "received-file".into();
    }
    let stem = Path::new(&cleaned)
        .file_stem()
        .map(|value| value.to_string_lossy().to_uppercase())
        .unwrap_or_default();
    let reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if reserved {
        format!("received-{cleaned}")
    } else {
        cleaned
    }
}

fn unique_destination(directory: &Path, file_name: &str) -> PathBuf {
    let mut candidate = directory.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(file_name)
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let extension = Path::new(file_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let mut sequence = 1u32;
    loop {
        candidate = directory.join(format!("{stem} ({sequence}){extension}"));
        if !candidate.exists() {
            return candidate;
        }
        sequence += 1;
    }
}

async fn respond_json(
    stream: &mut TcpStream,
    status: u16,
    payload: &serde_json::Value,
) -> io::Result<()> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        422 => "Unprocessable Entity",
        500 => "Internal Server Error",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&body).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_percent_encoding_round_trips_unicode() {
        let encoded = super::super::api::urlencode("测试 报告.txt");
        assert_eq!(percent_decode(&encoded).as_deref(), Some("测试 报告.txt"));
    }

    #[test]
    fn sanitize_windows_reserved_and_invalid_names() {
        assert_eq!(sanitize_file_name("a/b:c?.txt"), "b_c_.txt");
        assert_eq!(sanitize_file_name("CON.txt"), "received-CON.txt");
        assert_eq!(sanitize_file_name(".."), "received-file");
    }
}
