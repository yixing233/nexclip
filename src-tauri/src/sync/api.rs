//! REST 客户端:与旧版 ServerApi 逐端点对齐(X-Device-Id/X-Device-Token 头鉴权)。
//!
//! 错误语义(ApiException 移植):凭证类错误按响应体 code 字段区分,
//! credential_missing(请求没带凭证)不清除本地配对状态,credential_invalid /
//! credential_revoked(凭证失效/被移除)才需要重新配对。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use std::time::Duration;
use super::route;

const TIMEOUT_SECS: u64 = 15;

/// API 错误(与旧版 ApiException 对齐)。
#[derive(Debug, Clone)]
pub struct ApiError {
    pub message: String,
    pub status: Option<u16>,
    pub code: Option<String>,
}

impl ApiError {
    pub fn is_credential_missing(&self) -> bool {
        self.code.as_deref() == Some("credential_missing")
    }
    pub fn is_credential_invalid(&self) -> bool {
        self.code.as_deref() == Some("credential_invalid")
    }
    pub fn is_credential_revoked(&self) -> bool {
        self.code.as_deref() == Some("credential_revoked") || self.status == Some(410)
    }
    /// 凭证失效/被移除(需要重新配对)。
    pub fn is_credential_dead(&self) -> bool {
        self.is_credential_invalid() || self.is_credential_revoked()
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// 服务端条目(GET/PUT /api/clipboard;System.Text.Json Web 默认 = camelCase)。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ClipboardEntry {
    #[serde(alias = "Id")]
    pub id: i64,
    #[serde(alias = "Starred")]
    pub starred: bool,
    #[serde(alias = "Remark")]
    pub remark: Option<String>,
    /// Text | Image(文件条目仅存本地,不经过服务端)
    #[serde(rename = "type", alias = "Type")]
    pub entry_type: String,
    #[serde(alias = "Text")]
    pub text: Option<String>,
    #[serde(alias = "Html")]
    pub html: Option<String>,
    #[serde(alias = "ImageRef")]
    pub image_ref: Option<String>,
    #[serde(alias = "ContentHash")]
    pub content_hash: Option<String>,
    #[serde(alias = "DeviceId")]
    pub device_id: String,
    #[serde(alias = "DeviceName")]
    pub device_name: Option<String>,
    #[serde(alias = "IsManual")]
    pub is_manual: bool,
    /// ISO-8601 UTC
    #[serde(alias = "CreatedAt")]
    pub created_at: Option<String>,
}

/// 设备列表项(GET /api/devices)。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeviceInfo {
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
    #[serde(alias = "LastSeenAt")]
    pub last_seen_at: Option<String>,
    #[serde(alias = "IsCurrent")]
    pub is_current: bool,
}

/// 文件互传条目(POST /api/files 返回 + FileTransferred 推送)。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FileTransferInfo {
    #[serde(alias = "FileId")]
    pub file_id: String,
    #[serde(alias = "FileName")]
    pub file_name: String,
    #[serde(alias = "Size")]
    pub size: i64,
    #[serde(alias = "ContentHash")]
    pub content_hash: String,
    #[serde(alias = "DeviceId")]
    pub device_id: String,
    #[serde(alias = "DeviceName")]
    pub device_name: Option<String>,
    #[serde(alias = "CreatedAt")]
    pub created_at: Option<String>,
    #[serde(alias = "DownloadUrl")]
    pub download_url: String,
    /// 文件传输 offer id，用于关联接收到的文件记录。
    #[serde(default)]
    pub offer_id: String,
}

fn endpoint(server_url: &str, path: &str) -> String {
    format!("{}/{}", server_url.trim_end_matches('/'), path.trim_start_matches('/'))
}

type Pool = LazyLock<Result<reqwest::Client, ApiError>>;

fn pool(builder: reqwest::ClientBuilder, timeout: u64) -> Result<reqwest::Client, ApiError> {
    builder.timeout(Duration::from_secs(timeout))
        .pool_idle_timeout(Duration::from_secs(75))
        .pool_max_idle_per_host(6)
        .build()
        .map_err(|e| ApiError { message: e.to_string(), status: None, code: None })
}

pub(super) fn client() -> Result<&'static reqwest::Client, ApiError> {
    static HTTP: Pool = LazyLock::new(|| pool(reqwest::Client::builder(), TIMEOUT_SECS));
    HTTP.as_ref().map_err(Clone::clone)
}

pub(super) fn direct_client() -> Result<&'static reqwest::Client, ApiError> {
    static DIRECT: Pool = LazyLock::new(|| pool(
        reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none()),
        TIMEOUT_SECS,
    ));
    DIRECT.as_ref().map_err(Clone::clone)
}

async fn execute(req: reqwest::RequestBuilder) -> Result<reqwest::Response, reqwest::Error> {
    let (standard, request) = req.build_split();
    let mut request = request?;
    if request.url().origin().ascii_serialization() == route::DIRECT
        && request.url().username().is_empty() && request.url().password().is_none()
        && request.url().path().starts_with("/api/") {
        let _ = request.url_mut().set_host(Some("nexclip.157342.xyz"));
    }
    let Some(url) = route::direct_url(request.url()) else {
        return standard.execute(request).await;
    };
    let Ok(direct) = direct_client() else { return standard.execute(request).await; };
    let fallback = request.try_clone();
    *request.url_mut() = url;
    match direct.execute(request).await {
        Err(error) => {
            route::unavailable();
            // Only a failed connection is safe to retry for writes. Streaming
            // bodies are not cloneable and stay in the existing retry queue.
            if let Some(original) = fallback {
                if error.is_connect() || *original.method() == reqwest::Method::GET {
                    return standard.execute(original).await;
                }
            }
            Err(error)
        }
        Ok(response) => {
            if response.status().is_server_error() {
                route::unavailable();
                if let Some(original) = fallback.filter(|r| *r.method() == reqwest::Method::GET) {
                    return standard.execute(original).await;
                }
            }
            Ok(response)
        }
    }
}

/// 解析错误响应 → (给用户看的描述, 机器可读 code)。
/// 401 的文案与 code 分离:调用方需要 code 区分"缺少凭证"与"凭证无效"。
async fn read_error_detail(resp: reqwest::Response) -> ApiError {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let mut server_error = None;
    let mut code = None;
    if !body.trim().is_empty() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(e) = v.get("error").and_then(|x| x.as_str()) {
                if !e.trim().is_empty() {
                    server_error = Some(e.to_string());
                }
            }
            if let Some(c) = v.get("code").and_then(|x| x.as_str()) {
                code = Some(c.to_string());
            }
        }
    }
    let message = if let Some(e) = server_error {
        format!("服务器拒绝请求:{e}")
    } else if status == 401 {
        "服务器拒绝请求:设备未配对、配对已失效或设备已被移除,请重新完成配对。".into()
    } else {
        let status_message = match status {
            400 => "请求参数无效",
            403 => "没有权限执行此操作",
            404 => "服务器接口不存在,请确认服务端版本",
            409 => "请求与服务器当前状态冲突",
            410 => "设备已被移除,请重新完成配对",
            413 => "请求内容超过服务器允许的大小",
            429 => "请求过于频繁,请稍后重试",
            s if s >= 500 => "服务器内部发生错误",
            s => return ApiError {
                message: format!("服务器返回 {s}"),
                status: Some(status),
                code,
            },
        };
        format!("服务器请求失败:{status_message}。")
    };
    ApiError { message, status: Some(status), code }
}

/// 带设备鉴权的请求执行(统一错误转换)。
async fn send(
    req: reqwest::RequestBuilder,
    device_id: &str,
    token: &str,
) -> Result<reqwest::Response, ApiError> {
    send_allowing(req, device_id, token, &[]).await
}

async fn send_allowing(
    req: reqwest::RequestBuilder, device_id: &str, token: &str, allowed: &[u16],
) -> Result<reqwest::Response, ApiError> {
    send_prepared(with_device_auth(req, device_id, token), allowed).await
}

fn with_device_auth(
    req: reqwest::RequestBuilder, device_id: &str, token: &str,
) -> reqwest::RequestBuilder {
    if !device_id.trim().is_empty() && !token.trim().is_empty() {
        req.header("X-Device-Id", device_id).header("X-Device-Token", token)
    } else {
        req
    }
}

async fn send_prepared(
    req: reqwest::RequestBuilder, allowed: &[u16],
) -> Result<reqwest::Response, ApiError> {
    let resp = execute(req).await.map_err(|e| ApiError {
        message: describe_transport_error(&e),
        status: None,
        code: None,
    })?;
    if resp.status().is_success() || allowed.contains(&resp.status().as_u16()) {
        Ok(resp)
    } else {
        Err(read_error_detail(resp).await)
    }
}

async fn send_json<T: serde::de::DeserializeOwned>(
    req: reqwest::RequestBuilder,
    device_id: &str,
    token: &str,
) -> Result<T, ApiError> {
    let resp = send(req, device_id, token).await?;
    resp.json::<T>().await.map_err(|e| ApiError {
        message: format!("服务器返回的数据格式无效:{e}"),
        status: None,
        code: None,
    })
}

/// 把 reqwest 传输错误转成用户可读文案(与旧版 DescribeException 对齐)。
fn describe_transport_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "服务器响应超时,请确认服务器正在运行,并检查当前网络连接。".into();
    }
    if e.is_connect() {
        if e.to_string().to_lowercase().contains("dns") {
            return "无法找到服务器主机,请检查服务器地址和 DNS 设置。".into();
        }
        return "无法连接到服务器,请检查服务器地址、端口、网络和防火墙设置。".into();
    }
    if e.is_decode() {
        return "服务器返回的数据格式无效,请确认服务端版本与客户端兼容。".into();
    }
    format!("请求失败:{e}")
}

/// MIME 猜测(注册表查值待后续;扩展名回退表与旧版一致)。
pub fn guess_content_type(file_name: &str) -> &'static str {
    let ext = file_name.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "txt" | "md" | "log" => "text/plain",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

// ---- 剪贴板同步 ----

/// PUT /api/clipboard:上传文本(html 非空时一并上传富文本片段)。
/// 内容未变化(服务端返回 unchanged)返回 None。
pub async fn put_text(
    server_url: &str, token: &str, text: &str,
    device_id: &str, device_name: &str,
    platform: &str, version: &str, is_manual: bool, html: Option<&str>, copy_id: &str,
) -> Result<Option<ClipboardEntry>, ApiError> {
    let payload = serde_json::json!({
        "type": "Text", "text": text, "html": html,
        "deviceId": device_id, "deviceName": device_name,
        "platform": platform, "version": version, "isManual": is_manual, "copyId": copy_id,
    });
    let json: serde_json::Value = send_json(
        client()?.put(endpoint(server_url, "/api/clipboard")).json(&payload),
        device_id, token,
    ).await?;
    if json.get("unchanged").and_then(|u| u.as_bool()) == Some(true) {
        return Ok(None);
    }
    Ok(serde_json::from_value(json).ok())
}

/// POST /api/clipboard/send:发送文本给指定的一批目标设备(即时互传)。
pub async fn send_to_devices(
    server_url: &str, token: &str, text: &str,
    device_id: &str, device_name: &str, target_device_ids: &[String],
) -> Result<Option<ClipboardEntry>, ApiError> {
    let payload = serde_json::json!({
        "text": text, "deviceId": device_id, "deviceName": device_name,
        "deviceIds": target_device_ids, "isManual": true,
    });
    let json: serde_json::Value = send_json(
        client()?.post(endpoint(server_url, "/api/clipboard/send")).json(&payload),
        device_id, token,
    ).await?;
    Ok(serde_json::from_value(json).ok())
}

/// POST /api/clipboard/image:上传图片(multipart)。
pub async fn upload_image(
    server_url: &str, token: &str, png_bytes: Vec<u8>,
    device_id: &str, device_name: &str,
    platform: &str, version: &str, is_manual: bool, copy_id: &str,
) -> Result<Option<ClipboardEntry>, ApiError> {
    if png_bytes.len() > crate::capture::MAX_IMAGE_BYTES {
        return Err(ApiError { message: "图片超过 10MB 同步上限".into(), status: Some(413), code: None });
    }
    let part = reqwest::multipart::Part::bytes(png_bytes)
        .file_name("clipboard.png")
        .mime_str("image/png")
        .map_err(|e| ApiError { message: e.to_string(), status: None, code: None })?;
    let mut form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("copyId", copy_id.to_string())
        .text("deviceId", device_id.to_string())
        .text("deviceName", device_name.to_string());
    if is_manual {
        form = form.text("isManual", "true");
    }
    if !platform.trim().is_empty() {
        form = form.text("platform", platform.to_string());
    }
    if !version.trim().is_empty() {
        form = form.text("version", version.to_string());
    }
    let json: serde_json::Value = send_json(
        client()?.post(endpoint(server_url, "/api/clipboard/image")).multipart(form),
        device_id, token,
    ).await?;
    Ok(serde_json::from_value(json).ok())
}

/// GET /api/clipboard/history:远端历史(不含图片字节)。
pub async fn get_remote_history(
    server_url: &str, device_id: &str, token: &str,
    offset: i64, limit: i64, query: Option<&str>,
) -> Result<Vec<ClipboardEntry>, ApiError> {
    let mut path = format!("/api/clipboard/history?offset={offset}&limit={limit}");
    if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
        path += &format!("&q={}", urlencode(q));
    }
    let json: serde_json::Value = send_json(
        client()?.get(endpoint(server_url, &path)),
        device_id, token,
    ).await?;
    Ok(json
        .get("items")
        .and_then(|i| i.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|el| serde_json::from_value::<ClipboardEntry>(el.clone()).ok())
                .collect()
        })
        .unwrap_or_default())
}

/// PUT /api/clipboard/{id}:收藏/备注局部更新(sendRemark 才提交 remark,避免清掉别端写的备注)。
pub async fn update_entry_metadata(
    server_url: &str, device_id: &str, token: &str,
    id: i64, starred: Option<bool>, remark: Option<Option<&str>>,
) -> Result<(), ApiError> {
    let mut payload = serde_json::Map::new();
    if let Some(st) = starred {
        payload.insert("starred".into(), serde_json::Value::Bool(st));
    }
    if let Some(r) = remark {
        payload.insert("remark".into(), r.map(|v| serde_json::Value::String(v.to_string())).unwrap_or(serde_json::Value::Null));
    }
    send(
        client()?.put(endpoint(server_url, &format!("/api/clipboard/{id}"))).json(&payload),
        device_id, token,
    ).await?;
    Ok(())
}

/// GET /api/images/{ref}:下载图片字节(404 → None)。
pub async fn download_image(
    server_url: &str, device_id: &str, token: &str, image_ref: &str,
) -> Result<Option<Vec<u8>>, ApiError> {
    Ok(fetch_image(server_url, device_id, token, image_ref, false).await?.map(|(bytes, _)| bytes))
}

/// Older servers ignore the query parameter and return a reusable original.
pub async fn fetch_image(
    server_url: &str, device_id: &str, token: &str, image_ref: &str, thumbnail: bool,
) -> Result<Option<(Vec<u8>, bool)>, ApiError> {
    let mut request = client()?.get(endpoint(server_url, &format!("/api/images/{}", image_ref.trim_start_matches('/'))));
    if thumbnail {
        request = request.query(&[("thumbnail", "1")]);
    }
    let resp = send_allowing(
        request,
        device_id, token, &[404],
    ).await?;
    let status = resp.status().as_u16();
    if status == 404 || status == 204 {
        return Ok(None);
    }
    let is_thumbnail = resp.headers().get("x-nexclip-thumbnail").is_some_and(|h| h == "1");
    resp.bytes().await.map(|b| Some((b.to_vec(), is_thumbnail))).map_err(|e| ApiError {
        message: format!("图片下载失败: {e}"),
        status: Some(status),
        code: None,
    })
}

// ---- 文件互传 ----

const TRANSFER_TIMEOUT_SECS: u64 = 30 * 60;

fn transfer_client() -> Result<&'static reqwest::Client, ApiError> {
    static TRANSFER: Pool = LazyLock::new(|| pool(
        reqwest::Client::builder().connect_timeout(Duration::from_secs(TIMEOUT_SECS)),
        TRANSFER_TIMEOUT_SECS,
    ));
    TRANSFER.as_ref().map_err(Clone::clone)
}

/// 文件传输 offer(`POST /api/file-offers` 返回)。
fn default_file_offer_transport() -> String {
    "relay".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FileOffer {
    #[serde(alias = "OfferId", alias = "id", alias = "Id")]
    pub offer_id: String,
    #[serde(alias = "FileId")]
    pub file_id: String,
    #[serde(alias = "FileName", alias = "name", alias = "Name")]
    pub file_name: String,
    #[serde(alias = "Size")]
    pub size: i64,
    #[serde(alias = "Sha256", alias = "ContentHash", alias = "contentHash", alias = "hash")]
    pub sha256: String,
    #[serde(alias = "DeviceId")]
    pub device_id: String,
    #[serde(alias = "DeviceName")]
    pub device_name: Option<String>,
    #[serde(alias = "Ip")]
    pub ip: Option<String>,
    #[serde(alias = "TargetDeviceIds")]
    pub target_device_ids: Vec<String>,
    #[serde(alias = "TransferPort")]
    pub transfer_port: Option<u16>,
    #[serde(default = "default_file_offer_transport")]
    pub transport: String,
    #[serde(alias = "ExpiresAt")]
    pub expires_at: Option<String>,
}

impl FileOffer {
    pub fn uses_relay_transport(&self) -> bool {
        !self.transport.eq_ignore_ascii_case("lan")
    }
}

/// 服务端返回的目标设备连接信息(offer 响应中的 targets)。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FileOfferTarget {
    #[serde(alias = "Id")]
    pub id: String,
    #[serde(alias = "Name")]
    pub name: Option<String>,
    #[serde(alias = "Ip")]
    pub ip: Option<String>,
    #[serde(alias = "TransferPort")]
    pub transfer_port: Option<u16>,
    #[serde(alias = "Online")]
    pub online: bool,
}

/// POST /api/file-offers 响应: { offer, targets }。
#[derive(Debug, Clone, Default)]
pub struct FileOfferResponse {
    pub offer: FileOffer,
    pub targets: Vec<FileOfferTarget>,
}

/// FileTransferResponded 推送事件。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FileOfferSignal {
    #[serde(alias = "OfferId")]
    pub offer_id: String,
    #[serde(alias = "FileId")]
    pub file_id: String,
    pub action: String,
    #[serde(alias = "DeviceId")]
    pub device_id: String,
}

fn parse_file_offer(mut value: serde_json::Value) -> Result<FileOffer, ApiError> {
    if let Some(inner) = value.get("offer").filter(|inner| inner.is_object()) {
        value = inner.clone();
    } else if let Some(inner) = value.get("data").filter(|inner| inner.is_object()) {
        value = inner.clone();
    }
    let offer: FileOffer = serde_json::from_value(value).map_err(|error| ApiError {
        message: format!("服务器返回的文件 offer 无效: {error}"),
        status: None,
        code: None,
    })?;
    if offer.offer_id.trim().is_empty() {
        return Err(ApiError {
            message: "服务器返回的文件 offer 缺少 offerId".into(),
            status: None,
            code: None,
        });
    }
    Ok(offer)
}

fn parse_file_offer_response(value: serde_json::Value) -> Result<FileOfferResponse, ApiError> {
    let offer_value = value.get("offer").cloned().unwrap_or_else(|| value.clone());
    let offer = parse_file_offer(offer_value)?;
    let targets = value
        .get("targets")
        .and_then(|targets| targets.as_array())
        .map(|items| {
            items
                .iter()
                .cloned()
                .filter_map(|item| serde_json::from_value::<FileOfferTarget>(item).ok())
                .collect()
        })
        .unwrap_or_default();
    Ok(FileOfferResponse { offer, targets })
}

/// POST /api/file-offers: 创建默认通过服务器中继的文件传输信令。
#[allow(clippy::too_many_arguments)]
pub async fn create_file_offer(
    server_url: &str,
    token: &str,
    device_id: &str,
    device_name: &str,
    file_id: &str,
    file_name: &str,
    size: u64,
    content_hash: &str,
    target_device_ids: &[String],
    transfer_port: Option<u16>,
) -> Result<FileOfferResponse, ApiError> {
    let normalized_hash = content_hash.trim().to_ascii_lowercase();
    let mut payload = serde_json::json!({
        "fileId": file_id,
        "fileName": file_name,
        "size": size,
        "contentHash": &normalized_hash,
        "deviceId": device_id,
        "deviceName": device_name,
        "targetDeviceIds": target_device_ids,
        "transport": "relay",
    });
    if let Some(port) = transfer_port.filter(|port| *port > 0) {
        payload["transferPort"] = serde_json::json!(port);
    }
    let value: serde_json::Value = send_json(
        client()?
            .post(endpoint(server_url, "/api/file-offers"))
            .json(&payload),
        device_id,
        token,
    )
    .await?;
    parse_file_offer_response(value)
}

/// 接收端处理文件 offer，并通知服务端接受或拒绝。
pub async fn respond_file_offer(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    accept: bool,
) -> Result<(), ApiError> {
    let action = if accept { "accept" } else { "reject" };
    send(
        client()?
            .post(endpoint(server_url, &format!("/api/file-offers/{}/{action}", urlencode(offer_id))))
            .json(&serde_json::json!({})),
        device_id,
        token,
    )
    .await?;
    Ok(())
}

/// 接收端完成校验并落盘后通知服务端更新对应的短期 offer 状态。
pub async fn complete_file_offer(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    target_device_id: &str,
) -> Result<(), ApiError> {
    send(
        client()?
            .post(endpoint(server_url, &format!("/api/file-offers/{}/complete", urlencode(offer_id))))
            .json(&serde_json::json!({ "targetDeviceId": target_device_id })),
        device_id,
        token,
    )
    .await?;
    Ok(())
}

/// 接收端校验失败时立即结束服务器 relay 会话。
pub async fn fail_file_offer(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    target_device_id: &str,
    error: &str,
) -> Result<(), ApiError> {
    send(
        client()?
            .post(endpoint(server_url, &format!("/api/file-offers/{}/fail", urlencode(offer_id))))
            .json(&serde_json::json!({
                "targetDeviceId": target_device_id,
                "error": error,
            })),
        device_id,
        token,
    )
    .await?;
    Ok(())
}

/// 主动取消尚未完成或正在中继的文件 offer。
pub async fn cancel_file_offer(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    target_device_id: Option<&str>,
) -> Result<(), ApiError> {
    let mut payload = serde_json::json!({});
    if let Some(target) = target_device_id.filter(|value| !value.trim().is_empty()) {
        payload["targetDeviceId"] = serde_json::json!(target);
    }
    send(
        client()?
            .post(endpoint(server_url, &format!("/api/file-offers/{}/cancel", urlencode(offer_id))))
            .json(&payload),
        device_id,
        token,
    )
    .await?;
    Ok(())
}

/// 计算文件长度与 SHA-256，供 offer 与传输校验复用。
pub async fn file_sha256(file_path: &str) -> Result<(u64, String), ApiError> {
    let path = file_path.to_string();
    tokio::task::spawn_blocking(move || {
        let metadata = std::fs::metadata(&path).map_err(|error| ApiError {
            message: format!("读取文件失败: {error}"),
            status: None,
            code: None,
        })?;
        if !metadata.is_file() {
            return Err(ApiError {
                message: "仅支持发送文件".into(),
                status: None,
                code: None,
            });
        }
        let mut file = std::fs::File::open(&path).map_err(|error| ApiError {
            message: format!("读取文件失败: {error}"),
            status: None,
            code: None,
        })?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let read = std::io::Read::read(&mut file, &mut buffer).map_err(|error| ApiError {
                message: format!("读取文件失败: {error}"),
                status: None,
                code: None,
            })?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            total = total.saturating_add(read as u64);
        }
        Ok((total, format!("{:x}", hasher.finalize())))
    })
    .await
    .map_err(|error| ApiError {
        message: format!("计算文件校验值失败: {error}"),
        status: None,
        code: None,
    })?
}

struct StreamingFileState<F> {
    file: std::fs::File,
    sent: u64,
    total: u64,
    on_progress: F,
}

fn streaming_body<F>(file: std::fs::File, total: u64, mut on_progress: F) -> reqwest::Body
where
    F: FnMut(u64, u64) + Send + 'static,
{
    on_progress(0, total);
    let state = StreamingFileState {
        file,
        sent: 0,
        total,
        on_progress,
    };
    let stream = futures_util::stream::unfold(Some(state), |state| async move {
        let mut state = state?;
        const CHUNK: usize = 256 * 1024;
        let mut buffer = vec![0u8; CHUNK];
        match std::io::Read::read(&mut state.file, &mut buffer) {
            Ok(0) => None,
            Ok(read) => {
                buffer.truncate(read);
                state.sent = state.sent.saturating_add(read as u64);
                (state.on_progress)(state.sent, state.total);
                Some((Ok::<Vec<u8>, std::io::Error>(buffer), Some(state)))
            }
            Err(error) => Some((Err(error), None)),
        }
    });
    reqwest::Body::wrap_stream(stream)
}

fn relay_url(
    server_url: &str, offer_id: &str, target_device_id: &str,
) -> String {
    endpoint(
        server_url,
        &format!(
            "/api/file-offers/{}/relay/{}",
            urlencode(offer_id),
            urlencode(target_device_id)
        ),
    )
}

/// 接收端通过服务器中继读取文件字节流。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_relay_stream(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    target_device_id: &str,
    file_id: &str,
    sha256: &str,
) -> Result<reqwest::Response, ApiError> {
    if offer_id.trim().is_empty() || target_device_id.trim().is_empty() {
        return Err(ApiError {
            message: "offerId 或目标设备为空".into(),
            status: None,
            code: None,
        });
    }
    let normalized_hash = sha256.trim().to_ascii_lowercase();
    let request = transfer_client()?
        .get(relay_url(server_url, offer_id, target_device_id))
        .header("X-File-Id", file_id.trim())
        .header("X-Content-Sha256", &normalized_hash);
    send_prepared(with_device_auth(request, device_id, token), &[]).await
}

/// 发送端通过服务器中继流式 PUT 文件。
#[allow(clippy::too_many_arguments)]
pub async fn send_file_to_peer<F>(
    server_url: &str,
    token: &str,
    device_id: &str,
    offer_id: &str,
    target_device_id: &str,
    file_id: &str,
    file_path: &str,
    size: u64,
    sha256: &str,
    on_progress: F,
    control: super::engine::TransferControl,
) -> Result<(), ApiError>
where
    F: FnMut(u64, u64) + Send + 'static,
{
    if offer_id.trim().is_empty() || target_device_id.trim().is_empty() {
        return Err(ApiError {
            message: "offerId 或目标设备为空".into(),
            status: None,
            code: None,
        });
    }
    let metadata = std::fs::metadata(file_path).map_err(|error| ApiError {
        message: format!("读取文件失败: {error}"),
        status: None,
        code: None,
    })?;
    if !metadata.is_file() {
        return Err(ApiError {
            message: "仅支持发送文件".into(),
            status: None,
            code: None,
        });
    }
    let total_bytes = metadata.len();
    if total_bytes != size {
        return Err(ApiError {
            message: "文件在创建 offer 后发生变化，请重试".into(),
            status: None,
            code: None,
        });
    }
    let normalized_hash = sha256.trim().to_ascii_lowercase();
    if normalized_hash.len() != 64
        || !normalized_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(ApiError {
            message: "文件 sha256 无效".into(),
            status: None,
            code: None,
        });
    }
    let file = std::fs::File::open(file_path).map_err(|error| ApiError {
        message: format!("读取文件失败: {error}"),
        status: None,
        code: None,
    })?;
    let body = streaming_body(file, total_bytes, on_progress);
    let request = transfer_client()?
        .put(relay_url(server_url, offer_id, target_device_id))
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", total_bytes.to_string())
        .header("X-File-Id", file_id.trim())
        .header("X-Content-Sha256", &normalized_hash)
        .body(body);
    let response = tokio::select! {
        result = send_prepared(with_device_auth(request, device_id, token), &[]) => result?,
        _ = control.wait_cancelled() => {
            return Err(ApiError { message: "传输已取消".into(), status: None, code: None });
        }
    };
    let status_body = tokio::select! {
        result = response.text() => result.map_err(|error| ApiError {
            message: format!("读取服务器中转状态失败: {error}"),
            status: None,
            code: None,
        })?,
        _ = control.wait_cancelled() => {
            return Err(ApiError { message: "传输已取消".into(), status: None, code: None });
        }
    };
    let final_line = status_body.lines().rev().map(str::trim).find(|line| line.starts_with("{"))
        .ok_or_else(|| ApiError {
            message: "服务器未返回中转完成状态".into(),
            status: None,
            code: None,
        })?;
    let result: serde_json::Value = serde_json::from_str(final_line).map_err(|error| ApiError {
        message: format!("服务器返回的中转状态无效: {error}"),
        status: None,
        code: None,
    })?;
    if !result.get("ok").and_then(|value| value.as_bool()).unwrap_or(false) {
        return Err(ApiError {
            message: result.get("error").and_then(|value| value.as_str()).unwrap_or("服务器未确认中转完成").to_string(),
            status: None,
            code: None,
        });
    }
    Ok(())
}

/// 内联粘贴图片的临时落盘文件；命令取消、失败或返回时由 Drop 自动清理。
pub struct TempTransferFile {
    dir: std::path::PathBuf,
    path: std::path::PathBuf,
}

impl TempTransferFile {
    pub fn create(file_name: &str, bytes: &[u8]) -> Result<Self, ApiError> {
        let raw = std::path::Path::new(file_name.trim())
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let cleaned: String = raw
            .chars()
            .map(|ch| if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            })
            .take(180)
            .collect();
        let cleaned = cleaned.trim().trim_end_matches(|ch| ch == '.' || ch == ' ').to_string();
        let safe_name = if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
            "clipboard-image.png".to_string()
        } else {
            let stem = std::path::Path::new(&cleaned)
                .file_stem()
                .map(|value| value.to_string_lossy().to_uppercase())
                .unwrap_or_default();
            let reserved = matches!(
                stem.as_str(),
                "CON" | "PRN" | "AUX" | "NUL"
                    | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
                    | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
            );
            if reserved { format!("paste-{cleaned}") } else { cleaned }
        };
        let dir = std::env::temp_dir().join(format!(
            "nexclip-transfer-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir(&dir).map_err(|e| ApiError {
            message: format!("创建临时传输目录失败: {e}"),
            status: None,
            code: None,
        })?;
        let path = dir.join(safe_name);
        let temp = Self { dir: dir.clone(), path: path.clone() };
        std::fs::write(&path, bytes).map_err(|e| ApiError {
            message: format!("写入临时传输文件失败: {e}"),
            status: None,
            code: None,
        })?;
        Ok(temp)
    }

    pub fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for TempTransferFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_dir(&self.dir);
    }
}

/// POST /api/files:上传任意文件(独立于剪贴板历史)。
pub async fn upload_file(
    server_url: &str, token: &str, file_path: &str,
    device_id: &str, device_name: &str, platform: &str, version: &str,
    target_device_ids: &[String],
) -> Result<Option<FileTransferInfo>, ApiError> {
    upload_file_with_progress(
        server_url, token, file_path, device_id, device_name, platform, version,
        target_device_ids, |_, _| {},
    ).await
}

/// POST /api/files:流式上传并按实际读出的文件字节回调进度。
pub async fn upload_file_with_progress<F>(
    server_url: &str, token: &str, file_path: &str,
    device_id: &str, device_name: &str, platform: &str, version: &str,
    target_device_ids: &[String],
    on_progress: F,
) -> Result<Option<FileTransferInfo>, ApiError>
where
    F: FnMut(u64, u64) + Send + 'static,
{
    let file_name = std::path::Path::new(file_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string());
    let metadata = std::fs::metadata(file_path).map_err(|e| ApiError {
        message: format!("读取文件失败: {e}"),
        status: None,
        code: None,
    })?;
    if !metadata.is_file() {
        return Err(ApiError {
            message: "仅支持发送文件".into(),
            status: None,
            code: None,
        });
    }
    let total_bytes = metadata.len();
    let file = std::fs::File::open(file_path).map_err(|e| ApiError {
        message: format!("读取文件失败: {e}"),
        status: None,
        code: None,
    })?;
    let body = streaming_body(file, total_bytes, on_progress);
    let part = reqwest::multipart::Part::stream_with_length(body, total_bytes)
        .file_name(file_name.clone())
        .mime_str(guess_content_type(&file_name))
        .map_err(|e| ApiError { message: e.to_string(), status: None, code: None })?;
    let mut form = reqwest::multipart::Form::new()
        .part("file", part)
        .text("deviceId", device_id.to_string())
        .text("deviceName", device_name.to_string())
        .text("deviceIds", target_device_ids.join(","));
    if !platform.trim().is_empty() {
        form = form.text("platform", platform.to_string());
    }
    if !version.trim().is_empty() {
        form = form.text("version", version.to_string());
    }
    let json: serde_json::Value = send_json(
        transfer_client()?.post(endpoint(server_url, "/api/files")).multipart(form),
        device_id, token,
    ).await?;
    Ok(serde_json::from_value(json).ok())
}

/// GET /api/files/{id}/download:下载文件内容(404/410/204 → None,服务端文件已丢失)。
pub async fn download_file(
    server_url: &str, device_id: &str, token: &str, file_id: &str,
) -> Result<Option<Vec<u8>>, ApiError> {
    let resp = send_allowing(
        transfer_client()?.get(endpoint(server_url, &format!("/api/files/{file_id}/download"))),
        device_id, token, &[404, 410],
    ).await?;
    let status = resp.status().as_u16();
    if status == 404 || status == 410 || status == 204 {
        return Ok(None);
    }
    resp.bytes().await.map(|b| Some(b.to_vec())).map_err(|e| ApiError {
        message: format!("文件下载失败: {e}"),
        status: Some(status),
        code: None,
    })
}

// ---- 配对 ----

/// 配对码生成结果(POST /api/pairing-codes)。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PairingCodeResult {
    #[serde(alias = "Code")]
    pub code: String,
    /// ISO-8601 UTC
    #[serde(alias = "ExpiresAt")]
    pub expires_at: Option<String>,
    #[serde(alias = "QrPayload")]
    pub qr_payload: Option<String>,
    #[serde(alias = "UserId")]
    pub user_id: Option<String>,
}

/// POST /api/pairing-codes:生成一次性配对码(一码一设备,10 分钟)。
pub async fn create_pairing_code(
    server_url: &str, device_id: &str, device_name: &str, device_token: &str,
) -> Result<PairingCodeResult, ApiError> {
    let payload = serde_json::json!({ "deviceId": device_id, "deviceName": device_name });
    send_json(
        client()?.post(endpoint(server_url, "/api/pairing-codes")).json(&payload),
        device_id, device_token,
    ).await
}

/// DELETE /api/pairing-codes/{code}:作废配对码(204/404 静默成功)。
pub async fn revoke_pairing_code(
    server_url: &str, code: &str, device_id: &str, device_token: &str,
) -> Result<(), ApiError> {
    let resp = send(
        client()?.delete(endpoint(
            server_url,
            &format!("/api/pairing-codes/{}", urlencode(code)),
        )),
        device_id,
        device_token,
    ).await?;
    let status = resp.status().as_u16();
    if status == 204 || status == 404 {
        return Ok(());
    }
    Err(read_error_detail(resp).await)
}

/// Activate a device or join an existing group. Never persist the activation code.
pub async fn pair(
    server_url: &str, code: &str, device_id: &str, device_name: &str,
    authorization_code: &str, current_token: &str,
) -> Result<(String, String, String), ApiError> {
    let payload = serde_json::json!({
        "code": code.trim(), "deviceId": device_id,
        "deviceName": device_name, "platform": "Windows", "authorizationCode": authorization_code.trim(),
    });
    let json: serde_json::Value = send_json(
        client()?.post(endpoint(server_url, if code.trim().is_empty() { "/api/pair/activate" } else { "/api/pair" })).json(&payload),
        device_id, current_token,
    ).await?;
    Ok((
        json.get("deviceToken").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        json.get("status").and_then(|v| v.as_str()).unwrap_or("approved").to_string(),
        json.get("userId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    ))
}

/// GET /api/devices:设备列表(鉴权失败返回空列表,与旧版一致)。
pub async fn get_devices(
    server_url: &str, device_id: &str, token: &str,
) -> Result<Vec<DeviceInfo>, ApiError> {
    let url = format!(
        "{}/api/devices?deviceId={}",
        server_url.trim_end_matches('/'),
        urlencode(device_id)
    );
    match send_json::<Vec<DeviceInfo>>(client()?.get(url), device_id, token).await {
        Ok(list) => Ok(list),
        Err(e) if e.status == Some(401) || e.status == Some(410) => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// DELETE /api/devices/{id}:移除/注销指定设备。
pub async fn remove_device(
    server_url: &str, actor_device_id: &str, token: &str, target_device_id: &str,
) -> Result<(), ApiError> {
    send(
        client()?.delete(endpoint(
            server_url,
            &format!("/api/devices/{}", urlencode(target_device_id)),
        )),
        actor_device_id,
        token,
    )
    .await?;
    Ok(())
}

/// PUT /api/devices/{id}:修改指定设备名称。
pub async fn rename_device(
    server_url: &str, actor_device_id: &str, token: &str,
    target_device_id: &str, new_name: &str,
) -> Result<(), ApiError> {
    let payload = serde_json::json!({ "name": new_name.trim() });
    send(
        client()?.put(endpoint(
            server_url,
            &format!("/api/devices/{}", urlencode(target_device_id)),
        )).json(&payload),
        actor_device_id,
        token,
    )
    .await?;
    Ok(())
}

/// GET /api/health:连接测试 → (成功?, 描述含延迟)。
pub async fn test_connection(server_url: &str) -> Result<(bool, String), ApiError> {
    if server_url.trim().is_empty() {
        return Ok((false, "请先输入服务器地址。".into()));
    }
    let start = std::time::Instant::now();
    let resp = execute(client()?.get(endpoint(server_url, "/api/health"))).await;
    let elapsed = start.elapsed().as_millis();
    match resp {
        Ok(r) => {
            let status = r.status().as_u16();
            if r.status().is_success() {
                Ok((true, format!("连接成功!服务器响应正常(延迟 {elapsed}ms)")))
            } else if status == 404 || status == 401 || status == 204 {
                Ok((true, format!("连接成功!服务器已响应(延迟 {elapsed}ms)")))
            } else {
                Ok((false, format!("服务器返回异常状态码:{status}")))
            }
        }
        Err(e) => Ok((false, describe_transport_error(&e))),
    }
}

pub(crate) fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn consecutive_requests_reuse_tcp_without_reusing_credentials() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            drop(listener);
            socket.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
            let mut input = BufReader::new(socket.try_clone().unwrap());
            for identity in ["first", "second"] {
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    assert!(input.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" { break; }
                    headers.push_str(&line.to_ascii_lowercase());
                }
                assert!(headers.contains(&format!("x-device-id: {identity}\r\n")));
                assert!(headers.contains(&format!("x-device-token: test-{identity}\r\n")));
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"items\":[]}").unwrap();
            }
        });
        for id in ["first", "second"] {
            get_remote_history(&url, id, &format!("test-{id}"), 0, 10, None).await.unwrap();
        }
        server.join().unwrap();
    }

    #[test]
    fn mime_guess() {
        assert_eq!(guess_content_type("a.png"), "image/png");
        assert_eq!(guess_content_type("b.JPEG"), "image/jpeg");
        assert_eq!(guess_content_type("noext"), "application/octet-stream");
        assert_eq!(guess_content_type("x.unknown"), "application/octet-stream");
    }

    #[test]
    fn endpoint_join() {
        assert_eq!(endpoint("http://x:5033/", "/api/health"), "http://x:5033/api/health");
        assert_eq!(endpoint("http://x:5033", "api/health"), "http://x:5033/api/health");
    }

    #[test]
    fn error_code_semantics() {
        let missing = ApiError { message: String::new(), status: Some(401), code: Some("credential_missing".into()) };
        let invalid = ApiError { message: String::new(), status: Some(401), code: Some("credential_invalid".into()) };
        let revoked = ApiError { message: String::new(), status: Some(410), code: None };
        // 缺少凭证 ≠ 凭证失效:不能清本地配对(2026-10-23 线上教训)
        assert!(missing.is_credential_missing() && !missing.is_credential_dead());
        assert!(invalid.is_credential_dead());
        assert!(revoked.is_credential_dead());
    }

    #[test]
    fn clipboard_entry_accepts_pascal_case_payload() {
        // 服务端/旧客户端可能返回 PascalCase;若字段被默忽略,
        // IsManual 会变成 false,互传消息随后被 chat_query 过滤掉。
        let v = serde_json::json!({
            "Id": 12357,
            "Type": "Text",
            "Text": "333826",
            "DeviceId": "e93f1cf5-89cf-49b7-b9d1-4a0c072cab0f",
            "DeviceName": "小米 14",
            "IsManual": true,
            "CreatedAt": "2026-11-18T16:31:39Z"
        });
        let entry: ClipboardEntry = serde_json::from_value(v).unwrap();
        assert_eq!(entry.id, 12357);
        assert_eq!(entry.entry_type, "Text");
        assert_eq!(entry.text.as_deref(), Some("333826"));
        assert_eq!(entry.device_name.as_deref(), Some("小米 14"));
        assert!(entry.is_manual);
    }

    #[test]
    fn clipboard_entry_accepts_camel_case_payload() {
        let v = serde_json::json!({
            "id": 1,
            "type": "Text",
            "text": "hello",
            "deviceId": "peer",
            "deviceName": "Phone",
            "isManual": true
        });
        let entry: ClipboardEntry = serde_json::from_value(v).unwrap();
        assert_eq!(entry.id, 1);
        assert!(entry.is_manual);
        assert_eq!(entry.device_id, "peer");
    }
}
