use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::Serialize;
use serde_json::Value;
use sevenz_rust2::{ArchiveReader, EntryDecision, Password};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

const DOWNLOAD_EVENT: &str = "ocr-engine-download-progress";
const CANCELLED_ERROR: &str = "__cancelled__";
const HTTP_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const OCR_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PROCESS_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_ARCHIVE_ENTRY_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_MEMORY_KB: usize = 512 * 1024;
const WINDOWS_OCR_DOCS_URL: &str = "https://learn.microsoft.com/windows/ai/apis/ocr";
const WINDOWS_OCR_LICENSE_URL: &str = "https://www.microsoft.com/useterms";
const RAPIDOCR_PROJECT_URL: &str = "https://github.com/hiroi-sora/RapidOCR-json";
const RAPIDOCR_LICENSE_URL: &str = "https://github.com/hiroi-sora/RapidOCR-json/blob/main/LICENSE";
const PADDLEOCR_PROJECT_URL: &str = "https://github.com/hiroi-sora/PaddleOCR-json";
const PADDLEOCR_LICENSE_URL: &str =
    "https://github.com/hiroi-sora/PaddleOCR-json/blob/main/LICENSE";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub download_bytes: Option<u64>,
    pub installed: bool,
    pub built_in: bool,
    pub supported: bool,
    pub license_url: String,
    pub project_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub engine_id: String,
    pub status: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Copy)]
struct EngineAsset {
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
    executable: &'static str,
    required_paths: &'static [&'static str],
    image_arg_prefix: &'static str,
}

#[derive(Clone, Copy)]
struct EngineDefinition {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    version: &'static str,
    built_in: bool,
    license_url: &'static str,
    project_url: &'static str,
    asset: Option<EngineAsset>,
}

const RAPIDOCR_ASSET: Option<EngineAsset> = Some(EngineAsset {
    url: "https://github.com/hiroi-sora/RapidOCR-json/releases/download/v0.2.0/RapidOCR-json_v0.2.0.7z",
    sha256: "7ad9b283d03436c6cd0296723188699299cb4e5cf9140b410c59543aa5793c40",
    bytes: 73_461_693,
    executable: "RapidOCR-json_v0.2.0/RapidOCR-json.exe",
    required_paths: &[
        "RapidOCR-json_v0.2.0/models/ch_PP-OCRv3_det_infer.onnx",
        "RapidOCR-json_v0.2.0/models/ch_PP-OCRv3_rec_infer.onnx",
        "RapidOCR-json_v0.2.0/models/ch_ppocr_mobile_v2.0_cls_infer.onnx",
        "RapidOCR-json_v0.2.0/models/ppocr_keys_v1.txt",
    ],
    image_arg_prefix: "--image_path=",
});

const PADDLEOCR_ASSET: Option<EngineAsset> = Some(EngineAsset {
    url: "https://github.com/hiroi-sora/PaddleOCR-json/releases/download/v1.4.1/PaddleOCR-json_v1.4.1_windows_x64.7z",
    sha256: "c0912a70acb1f8f18fafe1f438a2935292a6ec7e2859156fa48a33e91358d71d",
    bytes: 92_736_768,
    executable: "PaddleOCR-json_v1.4.1/PaddleOCR-json.exe",
    required_paths: &[
        "PaddleOCR-json_v1.4.1/models/config_chinese.txt",
        "PaddleOCR-json_v1.4.1/models/ch_PP-OCRv3_det_infer",
        "PaddleOCR-json_v1.4.1/models/ch_PP-OCRv3_rec_infer",
        "PaddleOCR-json_v1.4.1/models/ch_ppocr_mobile_v2.0_cls_infer",
        "PaddleOCR-json_v1.4.1/paddle_inference.dll",
        "PaddleOCR-json_v1.4.1/paddle2onnx.dll",
        "PaddleOCR-json_v1.4.1/onnxruntime.dll",
        "PaddleOCR-json_v1.4.1/opencv_world4100.dll",
        "PaddleOCR-json_v1.4.1/msvcp140.dll",
        "PaddleOCR-json_v1.4.1/vcruntime140.dll",
        "PaddleOCR-json_v1.4.1/vcruntime140_1.dll",
        "PaddleOCR-json_v1.4.1/vcomp140.dll",
    ],
    image_arg_prefix: "-image_path=",
});

static ENGINES: [EngineDefinition; 3] = [
    EngineDefinition {
        id: "windows",
        name: "Windows OCR",
        description: "使用 Windows 系统自带 OCR 语言包离线识别，无需下载。",
        version: "系统",
        built_in: true,
        license_url: WINDOWS_OCR_LICENSE_URL,
        project_url: WINDOWS_OCR_DOCS_URL,
        asset: None,
    },
    EngineDefinition {
        id: "rapidocr",
        name: "RapidOCR",
        description: "RapidOCR-json 便携版，适合普通 CPU 的本地离线文字识别。",
        version: "0.2.0",
        built_in: false,
        license_url: RAPIDOCR_LICENSE_URL,
        project_url: RAPIDOCR_PROJECT_URL,
        asset: RAPIDOCR_ASSET,
    },
    EngineDefinition {
        id: "paddleocr",
        name: "PaddleOCR",
        description: "PaddleOCR-json 便携版，提供本地离线文字识别。",
        version: "1.4.1",
        built_in: false,
        license_url: PADDLEOCR_LICENSE_URL,
        project_url: PADDLEOCR_PROJECT_URL,
        asset: PADDLEOCR_ASSET,
    },
];

struct ActiveDownload {
    token: u64,
    engine_id: String,
    total: u64,
    cancel: Arc<AtomicBool>,
}

struct DownloadControl {
    active: Option<ActiveDownload>,
    progress: Option<DownloadProgress>,
}

static DOWNLOAD_CONTROL: Mutex<DownloadControl> = Mutex::new(DownloadControl {
    active: None,
    progress: None,
});
static RUNTIME_LOCK: Mutex<()> = Mutex::new(());
static NEXT_TASK_ID: AtomicU64 = AtomicU64::new(1);

pub fn list() -> Result<Vec<EngineInfo>, String> {
    let root = engine_root().ok();
    Ok(ENGINES
        .iter()
        .map(|definition| engine_info(definition, root.as_deref()))
        .collect())
}

pub fn validate_selection(id: &str) -> Result<(), String> {
    let definition = find_engine(id).ok_or_else(|| format!("未知的 OCR 引擎: {id}"))?;
    if definition.built_in {
        if cfg!(target_os = "windows") {
            return Ok(());
        }
        return Err("当前平台不支持 Windows OCR".to_string());
    }

    ensure_platform_supported(definition)?;
    let asset = definition
        .asset
        .ok_or_else(|| "该 OCR 引擎暂未配置可信下载资源".to_string())?;
    let root = engine_root()?;
    if is_valid_install(&root, definition, &asset) {
        Ok(())
    } else {
        Err("OCR 引擎尚未安装或文件不完整".to_string())
    }
}

pub async fn download(app: AppHandle, id: String) -> Result<(), String> {
    let definition = find_engine(&id).ok_or_else(|| format!("未知的 OCR 引擎: {id}"))?;
    if definition.built_in {
        return Err("内置 OCR 引擎无需下载".to_string());
    }
    ensure_platform_supported(definition)?;
    let asset = definition
        .asset
        .ok_or_else(|| "该 OCR 引擎暂未配置可信下载资源".to_string())?;
    validate_asset_config(&asset)?;
    let root = engine_root()?;

    let (token, cancel, immediate) = {
        let mut control = lock_download_control();
        if control.active.is_some() {
            return Err("已有 OCR 引擎下载任务正在进行".to_string());
        }

        if is_valid_install(&root, definition, &asset) {
            let progress = DownloadProgress {
                engine_id: definition.id.to_string(),
                status: "ready".to_string(),
                downloaded: asset.bytes,
                total: Some(asset.bytes),
                error: None,
            };
            control.progress = Some(progress.clone());
            (0, None, Some(progress))
        } else {
            let token = NEXT_TASK_ID.fetch_add(1, Ordering::Relaxed);
            let cancel = Arc::new(AtomicBool::new(false));
            let progress = DownloadProgress {
                engine_id: definition.id.to_string(),
                status: "downloading".to_string(),
                downloaded: 0,
                total: Some(asset.bytes),
                error: None,
            };
            control.active = Some(ActiveDownload {
                token,
                engine_id: definition.id.to_string(),
                total: asset.bytes,
                cancel: Arc::clone(&cancel),
            });
            control.progress = Some(progress.clone());
            (token, Some(cancel), None)
        }
    };

    if let Some(progress) = immediate {
        emit_progress(&app, &progress);
        return Ok(());
    }

    let cancel = cancel.expect("新下载任务必须带取消标记");
    emit_progress(
        &app,
        &DownloadProgress {
            engine_id: definition.id.to_string(),
            status: "downloading".to_string(),
            downloaded: 0,
            total: Some(asset.bytes),
            error: None,
        },
    );
    let mut guard = ActiveTaskGuard {
        token,
        app: app.clone(),
        finished: false,
    };

    let result = execute_download(&app, &root, definition, asset, token, Arc::clone(&cancel)).await;
    let (status, downloaded, error) = match &result {
        Ok(()) => ("ready", Some(asset.bytes), None),
        Err(error) if error == CANCELLED_ERROR => ("cancelled", None, None),
        Err(error) => ("error", None, Some(error.clone())),
    };
    if let Some(progress) = finish_download(token, status, downloaded, error) {
        emit_progress(&app, &progress);
    }
    guard.finished = true;
    result
}

pub fn cancel_download(id: &str) -> Result<(), String> {
    let control = lock_download_control();
    let Some(active) = control.active.as_ref() else {
        return Err("当前没有该引擎的下载任务".to_string());
    };
    if active.engine_id != id {
        return Err("当前没有该引擎的下载任务".to_string());
    }
    active.cancel.store(true, Ordering::SeqCst);
    Ok(())
}

pub fn download_state() -> Option<DownloadProgress> {
    lock_download_control().progress.clone()
}

pub fn remove(id: &str) -> Result<(), String> {
    let definition = find_engine(id).ok_or_else(|| format!("未知的 OCR 引擎: {id}"))?;
    if definition.built_in {
        return Err("内置 OCR 引擎不可卸载".to_string());
    }

    let _runtime = match RUNTIME_LOCK.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::WouldBlock) => return Err("引擎正在识别，请稍后删除".to_string()),
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
    };
    {
        let control = lock_download_control();
        if control
            .active
            .as_ref()
            .is_some_and(|active| active.engine_id == definition.id)
        {
            return Err("引擎正在下载，请稍后删除".to_string());
        }
    }

    let root = engine_root()?;
    let engine_dir = root.join(definition.id);
    match fs::symlink_metadata(&engine_dir) {
        Ok(metadata) if metadata.file_type().is_symlink() || metadata.is_file() => {
            fs::remove_file(&engine_dir).map_err(|error| format!("删除 OCR 引擎失败: {error}"))?;
        }
        Ok(_) => {
            fs::remove_dir_all(&engine_dir)
                .map_err(|error| format!("删除 OCR 引擎失败: {error}"))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("读取 OCR 引擎目录失败: {error}")),
    }

    let mut control = lock_download_control();
    if control.active.is_none()
        && control
            .progress
            .as_ref()
            .is_some_and(|progress| progress.engine_id == definition.id)
    {
        control.progress = None;
    }
    Ok(())
}

pub fn recognize_png(id: &str, png: &[u8]) -> Result<String, String> {
    if png.is_empty() {
        return Err("OCR 图片为空".to_string());
    }
    let temp = write_temp_png(png)?;
    recognize_external_image(id, &temp.path)
}

pub fn recognize_image(id: &str, path: &str) -> Result<String, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        let current =
            std::env::current_dir().map_err(|error| format!("读取当前目录失败: {error}"))?;
        return recognize_external_image(id, &current.join(path));
    }
    recognize_external_image(id, &path)
}

fn recognize_external_image(id: &str, image_path: &Path) -> Result<String, String> {
    let definition = find_engine(id).ok_or_else(|| format!("未知的 OCR 引擎: {id}"))?;
    if definition.built_in {
        return Err("Windows OCR 由系统内置实现处理".to_string());
    }
    ensure_platform_supported(definition)?;
    let asset = definition
        .asset
        .ok_or_else(|| "该 OCR 引擎暂未配置可信下载资源".to_string())?;
    validate_asset_config(&asset)?;
    let metadata =
        fs::metadata(image_path).map_err(|error| format!("读取 OCR 图片信息失败: {error}"))?;
    if !metadata.is_file() {
        return Err("OCR 图片不是普通文件".to_string());
    }

    let root = engine_root()?;
    let _runtime = lock_runtime();
    if !is_valid_install(&root, definition, &asset) {
        return Err("OCR 引擎尚未安装或文件不完整".to_string());
    }
    let engine_dir = install_dir(&root, definition);
    let executable = resolve_installed_path(&engine_dir, asset.executable)?;
    let working_dir = executable.parent().unwrap_or(&engine_dir);

    let mut command = Command::new(&executable);
    command
        .current_dir(working_dir)
        .arg(image_argument(&asset, image_path))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_no_window(&mut command);

    let output = run_process_limited(command, OCR_TIMEOUT)?;
    parse_ocr_output(&output.stdout)
}

fn engine_info(definition: &EngineDefinition, root: Option<&Path>) -> EngineInfo {
    let installed = if definition.built_in {
        true
    } else {
        definition.asset.is_some_and(|asset| {
            root.is_some_and(|root| is_valid_install(root, definition, &asset))
        })
    };
    let supported = if definition.built_in {
        cfg!(target_os = "windows")
    } else {
        is_download_platform_supported()
            && definition
                .asset
                .is_some_and(|asset| validate_asset_config(&asset).is_ok())
    };
    EngineInfo {
        id: definition.id.to_string(),
        name: definition.name.to_string(),
        description: definition.description.to_string(),
        version: definition.version.to_string(),
        download_bytes: definition.asset.map(|asset| asset.bytes),
        installed,
        built_in: definition.built_in,
        supported,
        license_url: definition.license_url.to_string(),
        project_url: definition.project_url.to_string(),
    }
}

fn find_engine(id: &str) -> Option<&'static EngineDefinition> {
    ENGINES.iter().find(|definition| definition.id == id)
}

fn ensure_platform_supported(definition: &EngineDefinition) -> Result<(), String> {
    if definition.built_in {
        if cfg!(target_os = "windows") {
            return Ok(());
        }
        return Err("当前平台不支持 Windows OCR".to_string());
    }
    if !is_download_platform_supported() {
        return Err("当前平台架构不支持该 OCR 引擎".to_string());
    }
    Ok(())
}

fn is_download_platform_supported() -> bool {
    cfg!(all(target_os = "windows", target_arch = "x86_64"))
}

fn validate_asset_config(asset: &EngineAsset) -> Result<(), String> {
    if !asset.url.starts_with("https://") {
        return Err("OCR 引擎下载地址必须使用 HTTPS".to_string());
    }
    if asset.bytes == 0 {
        return Err("OCR 引擎下载大小无效".to_string());
    }
    if asset.sha256.len() != 64 || !asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("OCR 引擎下载校验值无效".to_string());
    }
    safe_relative_path(asset.executable)?;
    if asset.required_paths.is_empty() {
        return Err("OCR 引擎模型清单为空".to_string());
    }
    for required_path in asset.required_paths {
        safe_relative_path(required_path)?;
    }
    if asset.image_arg_prefix.is_empty() {
        return Err("OCR 引擎图片参数无效".to_string());
    }
    Ok(())
}

async fn execute_download(
    app: &AppHandle,
    root: &Path,
    definition: &EngineDefinition,
    asset: EngineAsset,
    token: u64,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    let engine_dir = root.join(definition.id);
    fs::create_dir_all(&engine_dir).map_err(|error| format!("创建 OCR 引擎目录失败: {error}"))?;
    let staging = engine_dir.join(format!(".staging-{token}"));
    fs::create_dir(&staging).map_err(|error| format!("创建暂存目录失败: {error}"))?;
    let mut staging_guard = StagingGuard {
        path: staging.clone(),
        cleanup: true,
    };
    let archive_path = staging.join("download.7z");
    let package_dir = staging.join("package");

    let client = reqwest::Client::builder()
        .user_agent("NexClip-Tauri/2.0")
        .connect_timeout(Duration::from_secs(30))
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|error| format!("创建下载客户端失败: {error}"))?;
    let response = client
        .get(asset.url)
        .send()
        .await
        .map_err(|error| format!("下载 OCR 引擎失败: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("下载服务器返回 {}", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > asset.bytes)
    {
        return Err("下载文件大小超过预期".to_string());
    }

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&archive_path)
        .map_err(|error| format!("创建下载文件失败: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_ERROR.to_string());
        }
        let chunk = chunk.map_err(|error| format!("下载中断: {error}"))?;
        let next = downloaded
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| "下载大小溢出".to_string())?;
        if next > asset.bytes {
            return Err("下载文件大小超过预期".to_string());
        }
        file.write_all(&chunk)
            .map_err(|error| format!("写入下载文件失败: {error}"))?;
        hasher.update(&chunk);
        downloaded = next;

        if last_emit.elapsed() >= Duration::from_millis(100) {
            last_emit = Instant::now();
            if let Some(progress) =
                update_progress(token, "downloading", downloaded, Some(asset.bytes), None)
            {
                emit_progress(app, &progress);
            }
        }
    }
    file.flush()
        .map_err(|error| format!("刷新下载文件失败: {error}"))?;
    file.sync_all()
        .map_err(|error| format!("同步下载文件失败: {error}"))?;
    drop(file);

    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }
    if downloaded != asset.bytes {
        return Err(format!(
            "下载文件大小不匹配，期望 {}，实际 {downloaded}",
            asset.bytes
        ));
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if !actual_hash.eq_ignore_ascii_case(asset.sha256) {
        return Err(format!(
            "SHA256 校验失败，期望 {}，实际 {actual_hash}",
            asset.sha256
        ));
    }
    if let Some(progress) =
        update_progress(token, "installing", asset.bytes, Some(asset.bytes), None)
    {
        emit_progress(app, &progress);
    }
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }

    let archive_for_extract = archive_path.clone();
    let package_for_extract = package_dir.clone();
    let cancel_for_extract = Arc::clone(&cancel);
    let extract_result = tauri::async_runtime::spawn_blocking(move || {
        extract_archive_limited(
            &archive_for_extract,
            &package_for_extract,
            cancel_for_extract,
        )
    })
    .await
    .map_err(|error| format!("OCR 引擎解压任务失败: {error}"))?;
    extract_result?;

    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }
    if !is_valid_install_dir(&package_dir, &asset) {
        return Err("下载的 OCR 引擎缺少可执行文件或模型文件".to_string());
    }

    let root_for_commit = root.to_path_buf();
    let definition_for_commit = *definition;
    let package_for_commit = package_dir.clone();
    let cancel_for_commit = Arc::clone(&cancel);
    let commit_result = tauri::async_runtime::spawn_blocking(move || {
        commit_install(
            &root_for_commit,
            &definition_for_commit,
            &asset,
            &package_for_commit,
            &cancel_for_commit,
        )
    })
    .await
    .map_err(|error| format!("OCR 引擎安装任务失败: {error}"))?;
    commit_result?;

    staging_guard.cleanup = false;
    if let Err(error) = fs::remove_dir_all(&staging) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!("清理 OCR 引擎暂存目录失败: {error}");
        }
    }
    Ok(())
}

fn commit_install(
    root: &Path,
    definition: &EngineDefinition,
    asset: &EngineAsset,
    package_dir: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let _runtime = lock_runtime();
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }
    let final_dir = install_dir(root, definition);
    if final_dir.exists() {
        if is_valid_install(root, definition, asset) {
            return Ok(());
        }
        fs::remove_dir_all(&final_dir)
            .map_err(|error| format!("清理不完整的 OCR 引擎目录失败: {error}"))?;
    }
    if let Some(parent) = final_dir.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建 OCR 引擎目录失败: {error}"))?;
    }
    fs::rename(package_dir, &final_dir)
        .map_err(|error| format!("提交 OCR 引擎文件失败: {error}"))?;
    Ok(())
}

fn extract_archive_limited(
    archive_path: &Path,
    output_dir: &Path,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    let file =
        File::open(archive_path).map_err(|error| format!("打开 OCR 引擎压缩包失败: {error}"))?;
    let source = CancellableFile {
        inner: file,
        cancel: Arc::clone(&cancel),
    };
    let mut archive =
        ArchiveReader::new_with_memory_limit(source, Password::empty(), MAX_ARCHIVE_MEMORY_KB)
            .map_err(|error| format!("解析 OCR 引擎压缩包失败: {error}"))?;
    archive.set_thread_count(1);
    if archive.archive().files.len() > MAX_ARCHIVE_ENTRIES {
        return Err("OCR 引擎压缩包文件数量超过限制".to_string());
    }

    fs::create_dir_all(output_dir).map_err(|error| format!("创建解压目录失败: {error}"))?;

    let mut planned = Vec::new();
    let mut entries = HashMap::with_capacity(archive.archive().files.len());
    let mut declared_total = 0u64;
    for (index, entry) in archive.archive().files.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_ERROR.to_string());
        }
        if archive.archive().is_file_encrypted(index) {
            return Err("不支持加密的 OCR 引擎压缩包".to_string());
        }
        validate_archive_entry(entry)?;
        let Some(relative) = archive_relative_path(entry.name(), entry.is_directory())? else {
            continue;
        };
        let normalized = archive_path_key(&relative);
        if entries.insert(normalized, entry.is_directory()).is_some() {
            return Err("OCR 引擎压缩包包含重复路径".to_string());
        }
        if !entry.is_directory() {
            let size = entry.size();
            if size > MAX_ARCHIVE_ENTRY_BYTES {
                return Err("OCR 引擎压缩包内单个文件过大".to_string());
            }
            declared_total = declared_total
                .checked_add(size)
                .ok_or_else(|| "OCR 引擎压缩包解压体积溢出".to_string())?;
            if declared_total > MAX_ARCHIVE_TOTAL_BYTES {
                return Err("OCR 引擎压缩包解压体积超过限制".to_string());
            }
        }
        planned.push(relative);
    }
    for relative in &planned {
        ensure_no_file_ancestor(relative, &entries)?;
    }

    let mut actual_total = 0u64;
    let extraction = archive.for_each_entries_with_decision(|entry, reader| {
        if cancel.load(Ordering::SeqCst) {
            return Err(archive_error(CANCELLED_ERROR));
        }
        validate_archive_entry(entry).map_err(archive_error)?;
        let Some(relative) =
            archive_relative_path(entry.name(), entry.is_directory()).map_err(archive_error)?
        else {
            return Ok(EntryDecision::Continue);
        };
        let destination = output_dir.join(relative);
        if entry.is_directory() {
            fs::create_dir_all(&destination)
                .map_err(|error| archive_error(format!("创建解压子目录失败: {error}")))?;
            return Ok(EntryDecision::Continue);
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| archive_error(format!("创建解压子目录失败: {error}")))?;
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&destination)
            .map_err(|error| archive_error(format!("创建解压文件失败: {error}")))?;
        let mut buffer = [0u8; 64 * 1024];
        let mut written = 0u64;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(archive_error(CANCELLED_ERROR));
            }
            let read = reader
                .read(&mut buffer)
                .map_err(sevenz_rust2::Error::from)?;
            if read == 0 {
                break;
            }
            written = written
                .checked_add(read as u64)
                .ok_or_else(|| archive_error("解压文件大小溢出"))?;
            if written > entry.size() || written > MAX_ARCHIVE_ENTRY_BYTES {
                return Err(archive_error("OCR 引擎压缩包实际解压大小超过声明"));
            }
            actual_total = actual_total
                .checked_add(read as u64)
                .ok_or_else(|| archive_error("OCR 引擎压缩包解压体积溢出"))?;
            if actual_total > MAX_ARCHIVE_TOTAL_BYTES {
                return Err(archive_error("OCR 引擎压缩包解压体积超过限制"));
            }
            output
                .write_all(&buffer[..read])
                .map_err(|error| archive_error(format!("写入解压文件失败: {error}")))?;
        }
        if written != entry.size() {
            return Err(archive_error("OCR 引擎压缩包文件大小与目录声明不一致"));
        }
        Ok(EntryDecision::Continue)
    });
    if let Err(error) = extraction {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_ERROR.to_string());
        }
        return Err(format!("解压 OCR 引擎压缩包失败: {error}"));
    }
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }
    Ok(())
}

struct CancellableFile {
    inner: File,
    cancel: Arc<AtomicBool>,
}

impl Read for CancellableFile {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                CANCELLED_ERROR,
            ));
        }
        self.inner.read(buffer)
    }
}

impl Seek for CancellableFile {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                CANCELLED_ERROR,
            ));
        }
        self.inner.seek(position)
    }
}

fn archive_error(message: impl Into<String>) -> sevenz_rust2::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message.into()).into()
}

fn validate_archive_entry(entry: &sevenz_rust2::ArchiveEntry) -> Result<(), String> {
    if entry.is_anti_item() {
        return Err("OCR 引擎压缩包包含 anti-item".to_string());
    }
    if !entry.has_windows_attributes {
        return Ok(());
    }
    let attributes = entry.windows_attributes();
    if attributes & 0x400 != 0 {
        return Err("OCR 引擎压缩包包含符号链接或重解析点".to_string());
    }
    if attributes & 0x8000 != 0 {
        let mode = (attributes >> 16) & 0xffff;
        let file_type = mode & 0o170000;
        if file_type == 0o120000 {
            return Err("OCR 引擎压缩包包含符号链接".to_string());
        }
        if file_type != 0 && file_type != 0o040000 && file_type != 0o100000 {
            return Err("OCR 引擎压缩包包含不支持的文件类型".to_string());
        }
    }
    Ok(())
}

fn ensure_no_file_ancestor(relative: &Path, entries: &HashMap<String, bool>) -> Result<(), String> {
    let mut ancestor = PathBuf::new();
    let components: Vec<_> = relative.components().collect();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        ancestor.push(component.as_os_str());
        if entries.get(&archive_path_key(&ancestor)) == Some(&false) {
            return Err("OCR 引擎压缩包路径与文件冲突".to_string());
        }
    }
    Ok(())
}

fn archive_path_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase()
}

fn archive_relative_path(raw_name: &str, is_dir: bool) -> Result<Option<PathBuf>, String> {
    if raw_name.contains('\0') {
        return Err("OCR 引擎压缩包包含非法路径".to_string());
    }
    let normalized = raw_name.replace('\\', "/");
    let trimmed = if is_dir {
        normalized.strip_suffix('/').unwrap_or(&normalized)
    } else {
        normalized.as_str()
    };
    if trimmed.is_empty() || (is_dir && trimmed == ".") {
        if is_dir {
            return Ok(None);
        }
        return Err("OCR 引擎压缩包包含空路径".to_string());
    }
    let mut result = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment == "." {
            continue;
        }
        validate_archive_segment(segment)?;
        result.push(segment);
    }
    if result.as_os_str().is_empty() {
        if is_dir {
            Ok(None)
        } else {
            Err("OCR 引擎压缩包包含空路径".to_string())
        }
    } else {
        Ok(Some(result))
    }
}

fn validate_archive_segment(segment: &str) -> Result<(), String> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Err("OCR 引擎压缩包包含路径穿越".to_string());
    }
    if segment.ends_with('.') || segment.ends_with(' ') {
        return Err("OCR 引擎压缩包包含非法文件名".to_string());
    }
    if segment.chars().any(|character| {
        character <= '\u{1f}' || matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*')
    }) {
        return Err("OCR 引擎压缩包包含非法字符".to_string());
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let reserved = matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (upper.len() == 4
        && (upper.starts_with("COM") || upper.starts_with("LPT"))
        && upper.as_bytes()[3].is_ascii_digit()
        && (upper.as_bytes()[3] != b'0'));
    if reserved {
        return Err("OCR 引擎压缩包包含 Windows 保留文件名".to_string());
    }
    Ok(())
}

fn is_valid_install(root: &Path, definition: &EngineDefinition, asset: &EngineAsset) -> bool {
    is_valid_install_dir(&install_dir(root, definition), asset)
}

fn is_valid_install_dir(dir: &Path, asset: &EngineAsset) -> bool {
    let Ok(root) = fs::canonicalize(dir) else {
        return false;
    };
    let Ok(executable) = resolve_installed_path(dir, asset.executable) else {
        return false;
    };
    let Ok(canonical_executable) = fs::canonicalize(executable) else {
        return false;
    };
    if !canonical_executable.is_file() || !canonical_executable.starts_with(&root) {
        return false;
    }
    for required_path in asset.required_paths {
        let Ok(relative) = safe_relative_path(required_path) else {
            return false;
        };
        let Ok(canonical_required) = fs::canonicalize(dir.join(relative)) else {
            return false;
        };
        if !canonical_required.exists() || !canonical_required.starts_with(&root) {
            return false;
        }
    }
    true
}

fn resolve_installed_path(dir: &Path, relative: &str) -> Result<PathBuf, String> {
    let relative = safe_relative_path(relative)?;
    let root = fs::canonicalize(dir).map_err(|error| format!("读取 OCR 引擎目录失败: {error}"))?;
    let target = dir.join(relative);
    let canonical =
        fs::canonicalize(&target).map_err(|error| format!("OCR 引擎文件缺失: {error}"))?;
    if !canonical.starts_with(&root) {
        return Err("OCR 引擎文件路径越界".to_string());
    }
    Ok(canonical)
}

fn safe_relative_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("OCR 引擎资源路径无效".to_string());
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return Err("OCR 引擎资源路径必须为相对路径".to_string());
    }
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(segment) => output.push(segment),
            _ => return Err("OCR 引擎资源路径包含非法段".to_string()),
        }
    }
    if output.as_os_str().is_empty() {
        return Err("OCR 引擎资源路径为空".to_string());
    }
    Ok(output)
}

fn install_dir(root: &Path, definition: &EngineDefinition) -> PathBuf {
    root.join(definition.id).join(definition.version)
}

fn engine_root() -> Result<PathBuf, String> {
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "无法读取 LOCALAPPDATA 目录".to_string())?;
    Ok(local_app_data.join("NexClip").join("ocr-engines"))
}

fn image_argument(asset: &EngineAsset, image_path: &Path) -> OsString {
    let mut argument = OsString::from(asset.image_arg_prefix);
    argument.push(image_path.as_os_str());
    argument
}

fn parse_ocr_output(stdout: &str) -> Result<String, String> {
    let value = stdout
        .lines()
        .rev()
        .filter_map(|line| {
            let line = line.trim().trim_start_matches('\u{feff}');
            if !line.starts_with('{') {
                return None;
            }
            serde_json::from_str::<Value>(line).ok()
        })
        .find(|value| value.get("code").and_then(Value::as_i64).is_some())
        .ok_or_else(|| "OCR 引擎没有返回包含 code 的 JSON 对象".to_string())?;

    let code = value
        .get("code")
        .and_then(Value::as_i64)
        .ok_or_else(|| "OCR 引擎输出缺少 code 字段".to_string())?;
    if code == 101 {
        return Ok(String::new());
    }
    if code != 100 {
        let message = value
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or("OCR 引擎返回错误");
        return Err(format!("{message}（code={code}）"));
    }

    let data = value
        .get("data")
        .ok_or_else(|| "OCR 引擎输出缺少 data 字段".to_string())?;
    if let Some(text) = data.as_str() {
        return Ok(text.trim().to_string());
    }
    let items = data
        .as_array()
        .ok_or_else(|| "OCR 引擎输出格式不受支持".to_string())?;
    let mut lines = Vec::with_capacity(items.len());
    for item in items {
        let text = item
            .as_str()
            .or_else(|| item.get("text").and_then(Value::as_str))
            .ok_or_else(|| "OCR 引擎输出缺少 text 字段".to_string())?;
        lines.push(text.to_string());
    }
    Ok(lines.join("\n").trim().to_string())
}

struct ProcessOutput {
    stdout: String,
}

fn run_process_limited(mut command: Command, timeout: Duration) -> Result<ProcessOutput, String> {
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 OCR 引擎失败: {error}"))?;
    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "读取 OCR 引擎标准输出失败".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "读取 OCR 引擎错误输出失败".to_string())?;
    let budget = Arc::new(AtomicUsize::new(0));
    let exceeded = Arc::new(AtomicBool::new(false));
    let stdout_rx = spawn_output_reader(stdout_pipe, Arc::clone(&budget), Arc::clone(&exceeded));
    let stderr_rx = spawn_output_reader(stderr_pipe, Arc::clone(&budget), Arc::clone(&exceeded));

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("等待 OCR 引擎退出失败: {error}"));
            }
        }
        if exceeded.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("OCR 引擎输出超过大小限制".to_string());
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("OCR 引擎识别超时".to_string());
        }
        std::thread::sleep(Duration::from_millis(20));
    };

    if exceeded.load(Ordering::SeqCst) {
        return Err("OCR 引擎输出超过大小限制".to_string());
    }
    let stdout = receive_process_output(stdout_rx, "标准输出")?;
    let stderr = receive_process_output(stderr_rx, "错误输出")?;
    if exceeded.load(Ordering::SeqCst) {
        return Err("OCR 引擎输出超过大小限制".to_string());
    }
    if !status.success() {
        return Err(format_process_failure(status, &stderr));
    }
    Ok(ProcessOutput {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
    })
}

fn spawn_output_reader<R: Read + Send + 'static>(
    mut reader: R,
    budget: Arc<AtomicUsize>,
    exceeded: Arc<AtomicBool>,
) -> mpsc::Receiver<Result<Vec<u8>, String>> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0u8; 16 * 1024];
        let result = loop {
            match reader.read(&mut buffer) {
                Ok(0) => break Ok(output),
                Ok(read) => {
                    let used = budget.fetch_add(read, Ordering::SeqCst);
                    if used.saturating_add(read) > MAX_PROCESS_OUTPUT_BYTES {
                        exceeded.store(true, Ordering::SeqCst);
                        break Err("OCR 引擎输出超过大小限制".to_string());
                    }
                    output.extend_from_slice(&buffer[..read]);
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => break Err(format!("读取 OCR 引擎输出失败: {error}")),
            }
        };
        let _ = sender.send(result);
    });
    receiver
}

fn receive_process_output(
    receiver: mpsc::Receiver<Result<Vec<u8>, String>>,
    label: &str,
) -> Result<Vec<u8>, String> {
    match receiver.recv_timeout(Duration::from_secs(2)) {
        Ok(result) => result,
        Err(_) => Err(format!("读取 OCR 引擎{label}超时")),
    }
}

fn format_process_failure(status: ExitStatus, stderr: &[u8]) -> String {
    let message = String::from_utf8_lossy(stderr);
    let message = message.trim();
    if message.is_empty() {
        format!("OCR 引擎异常退出: {status}")
    } else {
        format!("OCR 引擎异常退出: {status}: {message}")
    }
}

fn configure_no_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

struct TempPng {
    path: PathBuf,
}

impl Drop for TempPng {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn write_temp_png(png: &[u8]) -> Result<TempPng, String> {
    let temp_dir = engine_root()?.join(".tmp");
    fs::create_dir_all(&temp_dir).map_err(|error| format!("创建 OCR 临时目录失败: {error}"))?;
    let path = temp_dir.join(format!("{}.png", uuid::Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| format!("创建 OCR 临时图片失败: {error}"))?;
    file.write_all(png)
        .map_err(|error| format!("写入 OCR 临时图片失败: {error}"))?;
    file.flush()
        .map_err(|error| format!("刷新 OCR 临时图片失败: {error}"))?;
    Ok(TempPng { path })
}

struct StagingGuard {
    path: PathBuf,
    cleanup: bool,
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        if self.cleanup {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

struct ActiveTaskGuard {
    token: u64,
    app: AppHandle,
    finished: bool,
}

impl Drop for ActiveTaskGuard {
    fn drop(&mut self) {
        if !self.finished {
            if let Some(progress) = finish_download(
                self.token,
                "error",
                None,
                Some("OCR 引擎下载任务异常终止".to_string()),
            ) {
                emit_progress(&self.app, &progress);
            }
        }
    }
}

fn lock_download_control() -> MutexGuard<'static, DownloadControl> {
    DOWNLOAD_CONTROL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_runtime() -> MutexGuard<'static, ()> {
    RUNTIME_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn update_progress(
    token: u64,
    status: &str,
    downloaded: u64,
    total: Option<u64>,
    error: Option<String>,
) -> Option<DownloadProgress> {
    let mut control = lock_download_control();
    let engine_id = control
        .active
        .as_ref()
        .filter(|active| active.token == token)?
        .engine_id
        .clone();
    let progress = DownloadProgress {
        engine_id,
        status: status.to_string(),
        downloaded,
        total,
        error,
    };
    control.progress = Some(progress.clone());
    Some(progress)
}

fn finish_download(
    token: u64,
    status: &str,
    downloaded: Option<u64>,
    error: Option<String>,
) -> Option<DownloadProgress> {
    let mut control = lock_download_control();
    let active = control.active.as_ref()?;
    if active.token != token {
        return None;
    }
    let engine_id = active.engine_id.clone();
    let total = active.total;
    let current_downloaded = control
        .progress
        .as_ref()
        .map(|progress| progress.downloaded)
        .unwrap_or(0);
    let progress = DownloadProgress {
        engine_id,
        status: status.to_string(),
        downloaded: downloaded.unwrap_or(current_downloaded),
        total: Some(total),
        error,
    };
    control.progress = Some(progress.clone());
    control.active = None;
    Some(progress)
}

fn emit_progress(app: &AppHandle, progress: &DownloadProgress) {
    if let Err(error) = app.emit(DOWNLOAD_EVENT, progress) {
        log::warn!("发送 OCR 引擎下载进度失败: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_paths_reject_traversal_absolute_and_windows_specials() {
        assert!(archive_relative_path("../escape.exe", false).is_err());
        assert!(archive_relative_path("dir/../../escape.exe", false).is_err());
        assert!(archive_relative_path("/absolute.exe", false).is_err());
        assert!(archive_relative_path("C:/absolute.exe", false).is_err());
        assert!(archive_relative_path("dir\\..\\escape.exe", false).is_err());
        assert!(archive_relative_path("CON.txt", false).is_err());
        assert!(archive_relative_path("dir/file.", false).is_err());
        assert_eq!(
            archive_relative_path("models/chinese/model.onnx", false)
                .unwrap()
                .unwrap(),
            PathBuf::from("models").join("chinese").join("model.onnx")
        );
        assert_eq!(
            archive_relative_path("models/", true).unwrap().unwrap(),
            PathBuf::from("models")
        );
        assert_eq!(archive_relative_path(".", true).unwrap(), None);
    }

    #[test]
    fn parses_supported_ocr_json_shapes() {
        assert_eq!(
            parse_ocr_output(
                "RapidOCR-json v1.1.0\nOCR init completed.\n{\"code\":100,\"data\":[{\"text\":\"你好\"},{\"text\":\"世界\"}]}"
            )
            .unwrap(),
            "你好\n世界"
        );
        assert_eq!(
            parse_ocr_output(
                "PaddleOCR-json v1.4.1\nOCR init completed.\n{\"code\":100,\"data\":[{\"text\":\"ok\"}]}"
            )
            .unwrap(),
            "ok"
        );
        assert_eq!(
            parse_ocr_output(r#"{"code":101,"data":"No text"}"#).unwrap(),
            ""
        );
        assert!(parse_ocr_output(r#"{"code":200,"data":"Image open failed"}"#).is_err());
    }

    #[test]
    fn audit_extracts_real_archives_and_runs_cli() {
        let Ok(audit_dir) = std::env::var("NEXCLIP_OCR_AUDIT_DIR") else {
            return;
        };
        let audit_dir = PathBuf::from(audit_dir);
        let work = std::env::temp_dir().join(format!(
            "nexclip-ocr-engine-extract-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir(&work).unwrap();
        for (archive_name, definition, asset) in [
            (
                "RapidOCR-json_v0.2.0.7z",
                find_engine("rapidocr").unwrap(),
                RAPIDOCR_ASSET.unwrap(),
            ),
            (
                "PaddleOCR-json_v1.4.1_windows_x64.7z",
                find_engine("paddleocr").unwrap(),
                PADDLEOCR_ASSET.unwrap(),
            ),
        ] {
            let destination = work.join(definition.id);
            extract_archive_limited(
                &audit_dir.join(archive_name),
                &destination,
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
            assert!(
                is_valid_install_dir(&destination, &asset),
                "{}",
                definition.id
            );

            let executable = destination.join(asset.executable);
            let mut command = Command::new(&executable);
            command
                .current_dir(executable.parent().unwrap())
                .arg(image_argument(
                    &asset,
                    &audit_dir.join("chinese-fixture.png"),
                ))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_no_window(&mut command);
            let output = run_process_limited(command, OCR_TIMEOUT).unwrap();
            assert_eq!(
                parse_ocr_output(&output.stdout).unwrap(),
                "离线识别测试中文输出"
            );
        }
        let _ = fs::remove_dir_all(&work);
    }
}
