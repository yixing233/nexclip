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
use crate::clipboard_tools::{OcrLine, OcrResult};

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
const RAPIDOCR_V5_PROJECT_URL: &str = "https://huggingface.co/opticsWolf/rapidocr-ppocrv5-onnx";
const RAPIDOCR_V5_LICENSE_URL: &str = "https://www.apache.org/licenses/LICENSE-2.0";
const RAPIDOCR_V5_SERVER_PROJECT_URL: &str = "https://huggingface.co/m92/rapidocr-pp-ocrv5-server-onnx";
const ORT_DML_VERSION: &str = "1.24.4";
const ORT_DML_URL: &str = "https://files.pythonhosted.org/packages/be/90/99566dc6398028e7691a5b12720fd85f757a0901818b84599d28abb3f085/onnxruntime_directml-1.24.4-cp311-cp311-win_amd64.whl";
const ORT_DML_SHA256: &str = "96642a787e5a6f33bf043521c0f06eb1eb663f6b830e5862a2026d03f9c90543";
const ORT_DML_BYTES: u64 = 25_106_000;
const PADDLEOCR_PROJECT_URL: &str = "https://github.com/hiroi-sora/PaddleOCR-json";
const PADDLEOCR_LICENSE_URL: &str =
    "https://github.com/hiroi-sora/PaddleOCR-json/blob/main/LICENSE";
const PP_FORMULANET_PROJECT_URL: &str = "https://huggingface.co/m92/pp-formulanet-plus-s-onnx";
const PP_FORMULANET_LICENSE_URL: &str = "https://www.apache.org/licenses/LICENSE-2.0";
pub const FORMULA_ENGINE_ID: &str = "pp-formulanet-plus-s";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub id: String,
    pub category: String,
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
struct ModelFile {
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
    filename: &'static str,
}

#[derive(Clone, Copy)]
struct ModelPackAsset {
    files: &'static [ModelFile],
    kind: ModelKind,
}

#[derive(Clone, Copy)]
enum ModelKind {
    Text {
        det_filename: &'static str,
        rec_filename: &'static str,
        dict_filename: &'static str,
        max_side_len: u32,
    },
    Formula,
}

impl ModelPackAsset {
    fn total_bytes(&self) -> u64 {
        self.files.iter().map(|file| file.bytes).sum()
    }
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
    model_pack: Option<ModelPackAsset>,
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

const RAPIDOCR_V5_FILES: &[ModelFile] = &[
    ModelFile {
        url: "https://huggingface.co/opticsWolf/rapidocr-ppocrv5-onnx/resolve/main/ppocrv5_det_infer.onnx",
        sha256: "a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d",
        bytes: 4_826_518,
        filename: "ppocrv5_det_infer.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/opticsWolf/rapidocr-ppocrv5-onnx/resolve/main/ppocrv5_rec_infer.onnx",
        sha256: "da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092",
        bytes: 16_534_782,
        filename: "ppocrv5_rec_infer.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/opticsWolf/rapidocr-ppocrv5-onnx/resolve/main/ppocrv5_dict.txt",
        sha256: "1ea29636956177e400af712d9782e7693f3fb25f98617bed10479d2965a836fd",
        bytes: 92_395,
        filename: "ppocrv5_dict.txt",
    },
];

const RAPIDOCR_V5_PACK: Option<ModelPackAsset> = Some(ModelPackAsset {
    kind: ModelKind::Text {
        det_filename: "ppocrv5_det_infer.onnx",
        rec_filename: "ppocrv5_rec_infer.onnx",
        dict_filename: "ppocrv5_dict.txt",
        max_side_len: 2048,
    },
    files: RAPIDOCR_V5_FILES,
});

const RAPIDOCR_V5_SERVER_FILES: &[ModelFile] = &[
    ModelFile {
        url: "https://huggingface.co/m92/rapidocr-pp-ocrv5-server-onnx/resolve/main/ch_PP-OCRv5_det_server.onnx",
        sha256: "0f8846b1d4bba223a2a2f9d9b44022fbc22cc019051a602b41a7fda9667e4cad",
        bytes: 88_118_768,
        filename: "ch_PP-OCRv5_det_server.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/m92/rapidocr-pp-ocrv5-server-onnx/resolve/main/ch_PP-OCRv5_rec_server.onnx",
        sha256: "e09385400eaaaef34ceff54aeb7c4f0f1fe014c27fa8b9905d4709b65746562a",
        bytes: 84_577_022,
        filename: "ch_PP-OCRv5_rec_server.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/opticsWolf/rapidocr-ppocrv5-onnx/resolve/main/ppocrv5_dict.txt",
        sha256: "1ea29636956177e400af712d9782e7693f3fb25f98617bed10479d2965a836fd",
        bytes: 92_395,
        filename: "ppocrv5_dict.txt",
    },
];

const RAPIDOCR_V5_SERVER_PACK: Option<ModelPackAsset> = Some(ModelPackAsset {
    kind: ModelKind::Text {
        det_filename: "ch_PP-OCRv5_det_server.onnx",
        rec_filename: "ch_PP-OCRv5_rec_server.onnx",
        dict_filename: "ppocrv5_dict.txt",
        max_side_len: 1536,
    },
    files: RAPIDOCR_V5_SERVER_FILES,
});

const PP_FORMULANET_FILES: &[ModelFile] = &[
    ModelFile {
        url: "https://huggingface.co/m92/pp-formulanet-plus-s-onnx/resolve/main/encoder.onnx",
        sha256: "a9db4fd392a664bb10632b160d0e9e0e353d483ae128e722c9c48466018a14de",
        bytes: 59_654_148,
        filename: "encoder.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/m92/pp-formulanet-plus-s-onnx/resolve/main/decoder.onnx",
        sha256: "4789c418b60a4d1db39d280d2e55ce9b6995971f8cede29fd235949219b571b3",
        bytes: 171_763_025,
        filename: "decoder.onnx",
    },
    ModelFile {
        url: "https://huggingface.co/m92/pp-formulanet-plus-s-onnx/resolve/main/tokenizer.json",
        sha256: "23d8fa64d068f450b61d6581dac0fe234441770365d64ba39ba74e34079bc022",
        bytes: 2_240_079,
        filename: "tokenizer.json",
    },
    ModelFile {
        url: "https://huggingface.co/m92/pp-formulanet-plus-s-onnx/resolve/main/config.json",
        sha256: "e9a5fbec717c13136f8362b10ccc83f863bdf4b1ff4a26c809f3fb17ec64c11c",
        bytes: 786,
        filename: "config.json",
    },
];

const PP_FORMULANET_PACK: Option<ModelPackAsset> = Some(ModelPackAsset {
    files: PP_FORMULANET_FILES,
    kind: ModelKind::Formula,
});

static ENGINES: [EngineDefinition; 6] = [
    EngineDefinition {
        id: "windows",
        name: "Windows OCR",
        description: "使用 Windows 系统自带 OCR 语言包离线识别，无需下载。",
        version: "系统",
        built_in: true,
        license_url: WINDOWS_OCR_LICENSE_URL,
        project_url: WINDOWS_OCR_DOCS_URL,
        asset: None,
        model_pack: None,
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
        model_pack: None,
    },
    EngineDefinition {
        id: "rapidocr-v5",
        name: "PP-OCRv5 极速版（DirectML）",
        description: "内置 DirectML GPU 加速 + 常驻推理，兼顾毫秒级速度与高准确率。",
        version: "5.0",
        built_in: false,
        license_url: RAPIDOCR_V5_LICENSE_URL,
        project_url: RAPIDOCR_V5_PROJECT_URL,
        asset: None,
        model_pack: RAPIDOCR_V5_PACK,
    },
    EngineDefinition {
        id: "rapidocr-v5-server",
        name: "PP-OCRv5 旗舰版（DirectML）",
        description: "PP-OCRv5 Server 旗舰模型，DirectML GPU 加速，复杂代码、小字与低对比度最强精度。",
        version: "5.0-server",
        built_in: false,
        license_url: RAPIDOCR_V5_LICENSE_URL,
        project_url: RAPIDOCR_V5_SERVER_PROJECT_URL,
        asset: None,
        model_pack: RAPIDOCR_V5_SERVER_PACK,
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
        model_pack: None,
    },
    EngineDefinition {
        id: FORMULA_ENGINE_ID,
        name: "PP-FormulaNet_plus-S（公式转 LaTeX）",
        description: "PaddleOCR 新一代数学公式离线识别模型，支持复杂公式、矩阵、分式与多行排版转 LaTeX。",
        version: "1.0",
        built_in: false,
        license_url: PP_FORMULANET_LICENSE_URL,
        project_url: PP_FORMULANET_PROJECT_URL,
        asset: None,
        model_pack: PP_FORMULANET_PACK,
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
    if definition.id == FORMULA_ENGINE_ID {
        return Err("该模型仅用于公式提取，不可设为文字 OCR 引擎".to_string());
    }
    if definition.built_in {
        if cfg!(target_os = "windows") {
            return Ok(());
        }
        return Err("当前平台不支持 Windows OCR".to_string());
    }

    ensure_platform_supported(definition)?;
    let root = engine_root()?;
    if is_definition_installed(&root, definition) {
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
    let root = engine_root()?;
    let total_bytes = download_total_bytes(&root, definition)?;

    let (token, cancel, immediate) = {
        let mut control = lock_download_control();
        if control.active.is_some() {
            return Err("已有 OCR 引擎下载任务正在进行".to_string());
        }

        if is_definition_installed(&root, definition) {
            let progress = DownloadProgress {
                engine_id: definition.id.to_string(),
                status: "ready".to_string(),
                downloaded: total_bytes,
                total: Some(total_bytes),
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
                total: Some(total_bytes),
                error: None,
            };
            control.active = Some(ActiveDownload {
                token,
                engine_id: definition.id.to_string(),
                total: total_bytes,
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
            total: Some(total_bytes),
            error: None,
        },
    );
    let mut guard = ActiveTaskGuard {
        token,
        app: app.clone(),
        finished: false,
    };

    let result = if let Some(pack) = definition.model_pack {
        execute_model_pack_download(&app, &root, definition, pack.files, total_bytes, token, Arc::clone(&cancel)).await
    } else if let Some(asset) = definition.asset {
        execute_download(&app, &root, definition, asset, token, Arc::clone(&cancel)).await
    } else {
        Err("该 OCR 引擎暂未配置可信下载资源".to_string())
    };
    let (status, downloaded, error) = match &result {
        Ok(()) => ("ready", Some(total_bytes), None),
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
    if definition.id == FORMULA_ENGINE_ID {
        crate::formula_ort::invalidate_cache();
    } else {
        crate::ocr_ort::invalidate_cache();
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

pub fn recognize_png(id: &str, png: &[u8]) -> Result<OcrResult, String> {
    if png.is_empty() {
        return Err("OCR 图片为空".to_string());
    }
    let temp = write_temp_png(png)?;
    recognize_external_image(id, &temp.path)
}

pub fn recognize_formula(image: &image::RgbaImage) -> Result<String, String> {
    let definition = find_engine(FORMULA_ENGINE_ID)
        .ok_or_else(|| "公式识别模型未注册".to_string())?;
    ensure_platform_supported(definition)?;
    let root = engine_root()?;
    let _runtime = lock_runtime();
    if !is_definition_installed(&root, definition) {
        return Err("FORMULA_MODEL_NOT_INSTALLED".to_string());
    }
    crate::ocr_ort::ensure_ort_initialized(&ort_dml_dir(&root).join("onnxruntime.dll"))?;
    crate::formula_ort::recognize(&install_dir(&root, definition), image)
}

pub fn recognize_image(id: &str, path: &str) -> Result<OcrResult, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        let current =
            std::env::current_dir().map_err(|error| format!("读取当前目录失败: {error}"))?;
        return recognize_external_image(id, &current.join(path));
    }
    recognize_external_image(id, &path)
}

fn recognize_external_image(id: &str, image_path: &Path) -> Result<OcrResult, String> {
    let definition = find_engine(id).ok_or_else(|| format!("未知的 OCR 引擎: {id}"))?;
    if definition.built_in {
        return Err("Windows OCR 由系统内置实现处理".to_string());
    }
    ensure_platform_supported(definition)?;
    let metadata =
        fs::metadata(image_path).map_err(|error| format!("读取 OCR 图片信息失败: {error}"))?;
    if !metadata.is_file() {
        return Err("OCR 图片不是普通文件".to_string());
    }

    let root = engine_root()?;
    let _runtime = lock_runtime();
    if !is_definition_installed(&root, definition) {
        return Err("OCR 引擎尚未安装或文件不完整".to_string());
    }

    if let Some(pack) = definition.model_pack {
        let ModelKind::Text { det_filename, rec_filename, dict_filename, max_side_len } = pack.kind else {
            return Err("请使用公式提取功能".to_string());
        };
        let pack_dir = install_dir(&root, definition);
        let ort_dll = ort_dml_dir(&root).join("onnxruntime.dll");
        let paths = crate::ocr_ort::OrtOcrPaths {
            cache_key: format!("{}:{}", definition.id, definition.version),
            ort_dll,
            det_model: pack_dir.join(det_filename),
            rec_model: pack_dir.join(rec_filename),
            dict_file: pack_dir.join(dict_filename),
            max_side_len,
        };
        return crate::ocr_ort::recognize_image(&paths, image_path);
    }

    let asset = definition
        .asset
        .ok_or_else(|| "该 OCR 引擎暂未配置可信下载资源".to_string())?;
    validate_asset_config(&asset)?;
    let engine_dir = install_dir(&root, definition);
    let executable = resolve_installed_path(&engine_dir, asset.executable)?;
    let working_dir = executable.parent().unwrap_or(&engine_dir);
    let mut command = Command::new(&executable);
    command
        .current_dir(working_dir)
        .args(extra_ocr_args(definition.id, working_dir))
        .arg(image_argument(&asset, image_path))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_no_window(&mut command);

    let output = run_process_limited(command, OCR_TIMEOUT)?;
    parse_ocr_output(
        &output.stdout,
        image::image_dimensions(image_path).unwrap_or_default(),
    )
}

fn engine_info(definition: &EngineDefinition, root: Option<&Path>) -> EngineInfo {
    let installed = if definition.built_in {
        true
    } else {
        root.is_some_and(|root| is_definition_installed(root, definition))
    };
    let supported = if definition.built_in {
        cfg!(target_os = "windows")
    } else {
        is_download_platform_supported()
            && (definition
                .asset
                .is_some_and(|asset| validate_asset_config(&asset).is_ok())
                || definition
                    .model_pack
                    .is_some_and(|pack| validate_model_pack_config(&pack).is_ok()))
    };
    let download_bytes = if let Some(asset) = definition.asset {
        Some(asset.bytes)
    } else if let Some(pack) = definition.model_pack {
        let pack_bytes = pack.total_bytes();
        let extra = if root.is_some_and(|r| !is_ort_dml_installed(r)) {
            ORT_DML_BYTES
        } else {
            0
        };
        Some(pack_bytes + extra)
    } else {
        None
    };
    EngineInfo {
        id: definition.id.to_string(),
        category: if definition.id == FORMULA_ENGINE_ID { "formula" } else { "ocr" }.to_string(),
        name: definition.name.to_string(),
        description: definition.description.to_string(),
        version: definition.version.to_string(),
        download_bytes,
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

fn validate_model_pack_config(pack: &ModelPackAsset) -> Result<(), String> {
    if pack.files.is_empty() {
        return Err("OCR 模型包文件列表为空".to_string());
    }
    if let ModelKind::Text { det_filename, rec_filename, dict_filename, .. } = pack.kind {
        safe_relative_path(det_filename)?;
        safe_relative_path(rec_filename)?;
        safe_relative_path(dict_filename)?;
    }
    for file in pack.files {
        if !file.url.starts_with("https://") || file.bytes == 0 {
            return Err("OCR 模型包下载配置无效".to_string());
        }
        if file.sha256.len() != 64 || !file.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("OCR 模型包校验摘要无效".to_string());
        }
        safe_relative_path(file.filename)?;
    }
    Ok(())
}

fn download_total_bytes(root: &Path, definition: &EngineDefinition) -> Result<u64, String> {
    if let Some(asset) = definition.asset {
        validate_asset_config(&asset)?;
        return Ok(asset.bytes);
    }
    if let Some(pack) = definition.model_pack {
        validate_model_pack_config(&pack)?;
        let mut total = pack.total_bytes();
        if !is_ort_dml_installed(root) {
            total = total.saturating_add(ORT_DML_BYTES);
        }
        return Ok(total);
    }
    Err("该 OCR 引擎暂未配置可信下载资源".to_string())
}

fn ort_dml_dir(root: &Path) -> PathBuf {
    root.join("ort-directml").join(ORT_DML_VERSION)
}

fn is_ort_dml_installed(root: &Path) -> bool {
    let dir = ort_dml_dir(root);
    dir.join("onnxruntime.dll").is_file() && dir.join("DirectML.dll").is_file()
}

fn is_definition_installed(root: &Path, definition: &EngineDefinition) -> bool {
    if definition.built_in {
        return true;
    }
    if let Some(asset) = definition.asset {
        return is_valid_install(root, definition, &asset);
    }
    if let Some(pack) = definition.model_pack {
        if !is_ort_dml_installed(root) {
            return false;
        }
        let dir = install_dir(root, definition);
        let Ok(canonical_root) = fs::canonicalize(&dir) else {
            return false;
        };
        return pack.files.iter().all(|file| {
            let Ok(rel) = safe_relative_path(file.filename) else {
                return false;
            };
            let Ok(target) = fs::canonicalize(dir.join(rel)) else {
                return false;
            };
            target.is_file() && target.starts_with(&canonical_root)
        });
    }
    false
}

async fn ensure_ort_dml_runtime(
    app: &AppHandle,
    root: &Path,
    client: &reqwest::Client,
    total_bytes: u64,
    token: u64,
    cancel: Arc<AtomicBool>,
) -> Result<u64, String> {
    if is_ort_dml_installed(root) {
        return Ok(0);
    }
    let runtime_root = root.join("ort-directml");
    fs::create_dir_all(&runtime_root)
        .map_err(|error| format!("创建 DirectML 运行时目录失败: {error}"))?;
    let staging = runtime_root.join(format!(".staging-{token}"));
    fs::create_dir(&staging).map_err(|error| format!("创建 DirectML 暂存目录失败: {error}"))?;
    let mut staging_guard = StagingGuard {
        path: staging.clone(),
        cleanup: true,
    };
    let nupkg_path = staging.join("ort-dml.nupkg");

    let response = client
        .get(ORT_DML_URL)
        .send()
        .await
        .map_err(|error| format!("下载 ONNX Runtime DirectML 失败: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "下载 ONNX Runtime DirectML 失败，服务器返回 {}",
            response.status()
        ));
    }

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&nupkg_path)
        .map_err(|error| format!("创建 DirectML 临时包失败: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_ERROR.to_string());
        }
        let chunk = chunk.map_err(|error| format!("下载 DirectML 中断: {error}"))?;
        let next = downloaded
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| "下载大小溢出".to_string())?;
        if next > ORT_DML_BYTES {
            return Err("ONNX Runtime DirectML 文件大小超过预期".to_string());
        }
        file.write_all(&chunk)
            .map_err(|error| format!("写入 DirectML 临时包失败: {error}"))?;
        hasher.update(&chunk);
        downloaded = next;

        if last_emit.elapsed() >= Duration::from_millis(100) {
            last_emit = Instant::now();
            if let Some(progress) =
                update_progress(token, "downloading", downloaded, Some(total_bytes), None)
            {
                emit_progress(app, &progress);
            }
        }
    }
    file.flush()
        .map_err(|error| format!("刷新 DirectML 临时包失败: {error}"))?;
    drop(file);

    if downloaded != ORT_DML_BYTES {
        return Err(format!(
            "ONNX Runtime DirectML 大小不匹配，期望 {ORT_DML_BYTES}，实际 {downloaded}"
        ));
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if !actual_hash.eq_ignore_ascii_case(ORT_DML_SHA256) {
        return Err("ONNX Runtime DirectML SHA256 校验失败".to_string());
    }

    let package_dir = staging.join("package");
    fs::create_dir(&package_dir)
        .map_err(|error| format!("创建 DirectML 解压目录失败: {error}"))?;
    let nupkg_for_extract = nupkg_path.clone();
    let pkg_for_extract = package_dir.clone();
    let root_for_commit = root.to_path_buf();
    let cancel_for_commit = Arc::clone(&cancel);
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let reader = fs::File::open(&nupkg_for_extract)
            .map_err(|error| format!("打开 DirectML 包失败: {error}"))?;
        let mut archive = zip::ZipArchive::new(reader)
            .map_err(|error| format!("解析 DirectML 包失败: {error}"))?;
        for (entry_name, out_name) in [
            ("onnxruntime/capi/onnxruntime.dll", "onnxruntime.dll"),
            ("onnxruntime/capi/DirectML.dll", "DirectML.dll"),
            (
                "onnxruntime/capi/onnxruntime_providers_shared.dll",
                "onnxruntime_providers_shared.dll",
            ),
        ] {
            if cancel_for_commit.load(Ordering::SeqCst) {
                return Err(CANCELLED_ERROR.to_string());
            }
            let Ok(mut entry) = archive.by_name(entry_name) else {
                if out_name == "onnxruntime.dll" || out_name == "DirectML.dll" {
                    return Err(format!("DirectML 包中缺少 {out_name}"));
                }
                continue;
            };
            let mut out = fs::File::create(pkg_for_extract.join(out_name))
                .map_err(|error| format!("写出 {out_name} 失败: {error}"))?;
            std::io::copy(&mut entry, &mut out)
                .map_err(|error| format!("解压 {out_name} 失败: {error}"))?;
        }
        let _runtime = lock_runtime();
        let final_dir = ort_dml_dir(&root_for_commit);
        if final_dir.exists() {
            if is_ort_dml_installed(&root_for_commit) {
                return Ok(());
            }
            fs::remove_dir_all(&final_dir)
                .map_err(|error| format!("清理旧 DirectML 目录失败: {error}"))?;
        }
        fs::rename(&pkg_for_extract, &final_dir)
            .map_err(|error| format!("提交 DirectML 运行时失败: {error}"))?;
        Ok(())
    })
    .await
    .map_err(|error| format!("解压 DirectML 运行时失败: {error}"))??;

    staging_guard.cleanup = false;
    let _ = fs::remove_dir_all(&staging);
    Ok(downloaded)
}

async fn execute_model_pack_download(
    app: &AppHandle,
    root: &Path,
    definition: &EngineDefinition,
    files: &'static [ModelFile],
    total_bytes: u64,
    token: u64,
    cancel: Arc<AtomicBool>,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent("NexClip-Tauri/2.0")
        .connect_timeout(Duration::from_secs(30))
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|error| format!("创建下载客户端失败: {error}"))?;

    let mut base_downloaded =
        ensure_ort_dml_runtime(app, root, &client, total_bytes, token, Arc::clone(&cancel)).await?;

    let engine_dir = root.join(definition.id);
    fs::create_dir_all(&engine_dir).map_err(|error| format!("创建 OCR 模型目录失败: {error}"))?;
    let staging = engine_dir.join(format!(".staging-{token}"));
    fs::create_dir(&staging).map_err(|error| format!("创建暂存目录失败: {error}"))?;
    let mut staging_guard = StagingGuard {
        path: staging.clone(),
        cleanup: true,
    };
    let package_dir = staging.join("package");
    fs::create_dir(&package_dir).map_err(|error| format!("创建模型安装目录失败: {error}"))?;

    for model_file in files {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_ERROR.to_string());
        }
        let response = client
            .get(model_file.url)
            .send()
            .await
            .map_err(|error| format!("下载模型文件 {} 失败: {error}", model_file.filename))?;
        if !response.status().is_success() {
            return Err(format!(
                "下载模型文件 {} 失败，服务器返回 {}",
                model_file.filename,
                response.status()
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > model_file.bytes)
        {
            return Err(format!("模型文件 {} 大小超过预期", model_file.filename));
        }

        let dst_path = package_dir.join(safe_relative_path(model_file.filename)?);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dst_path)
            .map_err(|error| format!("创建模型文件失败: {error}"))?;
        let mut hasher = Sha256::new();
        let mut file_downloaded = 0u64;
        let mut last_emit = Instant::now();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED_ERROR.to_string());
            }
            let chunk = chunk.map_err(|error| format!("下载中断: {error}"))?;
            let next = file_downloaded
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| "下载大小溢出".to_string())?;
            if next > model_file.bytes {
                return Err(format!("模型文件 {} 大小超过预期", model_file.filename));
            }
            file.write_all(&chunk)
                .map_err(|error| format!("写入模型文件失败: {error}"))?;
            hasher.update(&chunk);
            file_downloaded = next;

            if last_emit.elapsed() >= Duration::from_millis(100) {
                last_emit = Instant::now();
                let current = base_downloaded.saturating_add(file_downloaded);
                if let Some(progress) =
                    update_progress(token, "downloading", current, Some(total_bytes), None)
                {
                    emit_progress(app, &progress);
                }
            }
        }
        file.flush()
            .map_err(|error| format!("刷新模型文件失败: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步模型文件失败: {error}"))?;
        drop(file);

        if file_downloaded != model_file.bytes {
            return Err(format!(
                "模型文件 {} 大小不匹配，期望 {}，实际 {file_downloaded}",
                model_file.filename, model_file.bytes
            ));
        }
        let actual_hash = format!("{:x}", hasher.finalize());
        if !actual_hash.eq_ignore_ascii_case(model_file.sha256) {
            return Err(format!(
                "模型文件 {} SHA256 校验失败",
                model_file.filename
            ));
        }
        base_downloaded = base_downloaded.saturating_add(file_downloaded);
        if let Some(progress) =
            update_progress(token, "downloading", base_downloaded, Some(total_bytes), None)
        {
            emit_progress(app, &progress);
        }
    }

    if let Some(progress) =
        update_progress(token, "installing", total_bytes, Some(total_bytes), None)
    {
        emit_progress(app, &progress);
    }
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }

    let root_for_commit = root.to_path_buf();
    let definition_for_commit = *definition;
    let package_for_commit = package_dir.clone();
    let cancel_for_commit = Arc::clone(&cancel);
    let commit_result = tauri::async_runtime::spawn_blocking(move || {
        commit_model_pack_install(
            &root_for_commit,
            &definition_for_commit,
            &package_for_commit,
            &cancel_for_commit,
        )
    })
    .await
    .map_err(|error| format!("提交 OCR 模型包安装失败: {error}"))?;
    commit_result?;

    staging_guard.cleanup = false;
    let _ = fs::remove_dir_all(&staging);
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
    execute_download_with_offset(app, root, definition, asset, token, 0, asset.bytes, cancel).await
}

async fn execute_download_with_offset(
    app: &AppHandle,
    root: &Path,
    definition: &EngineDefinition,
    asset: EngineAsset,
    token: u64,
    progress_offset: u64,
    progress_total: u64,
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
                update_progress(token, "downloading", progress_offset.saturating_add(downloaded), Some(progress_total), None)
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
        update_progress(
            token,
            if progress_offset + asset.bytes < progress_total { "downloading" } else { "installing" },
            progress_offset.saturating_add(asset.bytes),
            Some(progress_total),
            None,
        )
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

fn commit_model_pack_install(
    root: &Path,
    definition: &EngineDefinition,
    package_dir: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let _runtime = lock_runtime();
    if cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED_ERROR.to_string());
    }
    let final_dir = install_dir(root, definition);
    if final_dir.exists() {
        if is_definition_installed(root, definition) {
            return Ok(());
        }
        fs::remove_dir_all(&final_dir)
            .map_err(|error| format!("清理不完整的 OCR 模型目录失败: {error}"))?;
    }
    if let Some(parent) = final_dir.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建 OCR 模型目录失败: {error}"))?;
    }
    fs::rename(package_dir, &final_dir)
        .map_err(|error| format!("提交 OCR 模型文件失败: {error}"))?;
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

fn extra_ocr_args(engine_id: &str, working_dir: &Path) -> Vec<&'static str> {
    match engine_id {
        "rapidocr" => {
            let mut args = Vec::new();
            let models_dir = working_dir.join("models");
            let v4_files = [
                "ch_PP-OCRv4_det_infer.onnx",
                "ch_ppocr_mobile_v2.0_cls_infer.onnx",
                "rec_ch_PP-OCRv4_infer.onnx",
                "dict_chinese.txt",
            ];
            if v4_files.iter().all(|name| models_dir.join(name).is_file()) {
                args.extend([
                    "--models=models",
                    "--det=ch_PP-OCRv4_det_infer.onnx",
                    "--cls=ch_ppocr_mobile_v2.0_cls_infer.onnx",
                    "--rec=rec_ch_PP-OCRv4_infer.onnx",
                    "--keys=dict_chinese.txt",
                ]);
            }
            args.push("--maxSideLen=2048");
            args
        }
        "paddleocr" => vec!["-limit_side_len=2048"],
        _ => Vec::new(),
    }
}

fn parse_ocr_output(stdout: &str, size: (u32, u32)) -> Result<OcrResult, String> {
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
        return Ok(OcrResult::default());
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
        return Ok(OcrResult::new(text.into(), vec![]));
    }
    let items = data
        .as_array()
        .ok_or_else(|| "OCR 引擎输出格式不受支持".to_string())?;
    let mut lines = Vec::with_capacity(items.len());
    let mut boxes = Vec::with_capacity(items.len());
    for item in items {
        let text = item
            .as_str()
            .or_else(|| item.get("text").and_then(Value::as_str))
            .ok_or_else(|| "OCR 引擎输出缺少 text 字段".to_string())?;
        if let Some(corners) = item.get("box").and_then(Value::as_array) {
            let points = corners
                .iter()
                .map(|p| Some((p.get(0)?.as_f64()?, p.get(1)?.as_f64()?)))
                .collect::<Option<Vec<_>>>();
            if let Some(points) = points.filter(|p| p.len() == 4) {
                boxes.extend(OcrLine::from_points(text, points, size));
            }
        }
        lines.push(text);
    }
    Ok(OcrResult::new(lines.join("\n"), boxes))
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
    fn ocr_coordinates_follow_image_size_and_incomplete_boxes_keep_full_text() {
        let input = r#"{"code":100,"data":[{"text":"第一行","box":[[10,10],[90,10],[90,30],[10,30]]},{"text":"Next","box":[[20,55],[102,50],[102,70],[20,75]]}]}"#;
        let result = parse_ocr_output(input, (100, 100)).unwrap();
        assert_eq!(result.text, "第一行\nNext");
        assert_eq!(result.lines.len(), 2);
        assert_eq!(result.lines[0].x, 0.1);
        assert_eq!(result.lines[1].y, 0.5);
        assert_eq!(result.lines[1].width, 0.8);
        assert_eq!(result.lines[1].height, 0.25);
        let broken = input.replace("102,50", "null,50");
        let fallback = parse_ocr_output(&broken, (100, 100)).unwrap();
        assert_eq!(fallback.text, result.text);
        assert!(fallback.lines.is_empty());
        assert!(parse_ocr_output(input, (0, 0)).unwrap().lines.is_empty());
    }

    #[test]
    fn parses_supported_ocr_json_shapes() {
        let parse_ocr_output = |s: &str| super::parse_ocr_output(s, (640, 240)).map(|r| r.text);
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
                parse_ocr_output(&output.stdout, (0, 0)).unwrap().text,
                "离线识别测试中文输出"
            );
        }
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn extra_ocr_args_selects_v4_models_when_present() {
        let dir = std::env::temp_dir().join(format!(
            "nexclip-ocr-args-test-{}",
            std::process::id()
        ));
        let models = dir.join("models");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&models).unwrap();

        assert_eq!(extra_ocr_args("rapidocr", &dir), vec!["--maxSideLen=2048"]);
        for name in [
            "ch_PP-OCRv4_det_infer.onnx",
            "ch_ppocr_mobile_v2.0_cls_infer.onnx",
            "rec_ch_PP-OCRv4_infer.onnx",
            "dict_chinese.txt",
        ] {
            fs::write(models.join(name), b"ok").unwrap();
        }
        assert_eq!(
            extra_ocr_args("rapidocr", &dir),
            vec![
                "--models=models",
                "--det=ch_PP-OCRv4_det_infer.onnx",
                "--cls=ch_ppocr_mobile_v2.0_cls_infer.onnx",
                "--rec=rec_ch_PP-OCRv4_infer.onnx",
                "--keys=dict_chinese.txt",
                "--maxSideLen=2048",
            ]
        );
        assert_eq!(
            extra_ocr_args("paddleocr", &dir),
            vec!["-limit_side_len=2048"]
        );
        assert!(extra_ocr_args("windows", &dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formula_pack_is_downloadable_but_cannot_replace_text_ocr() {
        let definition = find_engine(FORMULA_ENGINE_ID).unwrap();
        let pack = definition.model_pack.unwrap();
        validate_model_pack_config(&pack).unwrap();
        assert_eq!(pack.total_bytes(), 233_658_038);
        assert_eq!(engine_info(definition, None).category, "formula");
        assert!(validate_selection(FORMULA_ENGINE_ID).is_err());
    }

    #[test]
    fn rapidocr_v5_pack_config_is_valid_and_checks_runtime_dependency() {
        let def = find_engine("rapidocr-v5").expect("rapidocr-v5 engine defined");
        let pack = def.model_pack.expect("rapidocr-v5 model pack configured");
        validate_model_pack_config(&pack).expect("valid pack config");
        assert_eq!(pack.total_bytes(), 21_453_695);

        let server_def = find_engine("rapidocr-v5-server").expect("rapidocr-v5-server defined");
        let server_pack = server_def.model_pack.expect("rapidocr-v5-server pack configured");
        validate_model_pack_config(&server_pack).expect("valid server pack config");
        assert_eq!(server_pack.total_bytes(), 172_788_185);

        let root = std::env::temp_dir().join(format!(
            "nexclip-ocr-v5-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        assert!(!is_definition_installed(&root, def));

        let pack_dir = install_dir(&root, def);
        fs::create_dir_all(&pack_dir).unwrap();
        for f in pack.files {
            fs::write(pack_dir.join(f.filename), b"stub").unwrap();
        }
        // DirectML ORT runtime is still missing, so v5 should not report installed.
        assert!(!is_definition_installed(&root, def));

        let dml_dir = ort_dml_dir(&root);
        fs::create_dir_all(&dml_dir).unwrap();
        fs::write(dml_dir.join("onnxruntime.dll"), b"stub").unwrap();
        fs::write(dml_dir.join("DirectML.dll"), b"stub").unwrap();
        assert!(is_definition_installed(&root, def));

        let _ = fs::remove_dir_all(&root);
    }
}
