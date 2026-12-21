//! 历史条目的原生增强能力：本地 OCR 与向外拖拽。
//!
//! 命令只从历史库按 id 解析路径，不直接访问系统剪贴板或用户目录。

use std::sync::{Arc, Mutex};

use tauri::State;

use crate::history::{HistoryItem, TYPE_FILE, TYPE_IMAGE};
use crate::AppState;

mod native;

// 与 commands::SharedState 相同；commands 内的别名当前为模块私有。
type SharedState = Arc<Mutex<AppState>>;

fn item_by_id(state: &SharedState, id: i64) -> Result<HistoryItem, String> {
    let guard = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .history
        .find_by_id(id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "条目不存在".to_string())
}

fn ocr_image_path(item: &HistoryItem) -> Result<String, String> {
    if item.entry_type != TYPE_IMAGE {
        return Err("仅历史图片支持 OCR".to_string());
    }
    item.image_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| "图片缓存缺失".to_string())
}

fn drag_paths_for_item(item: &HistoryItem) -> Result<Vec<String>, String> {
    let paths = match item.entry_type.as_str() {
        TYPE_IMAGE => item
            .image_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .map(|path| vec![path.to_string()])
            .ok_or_else(|| "图片缓存缺失".to_string())?,
        TYPE_FILE => {
            let paths: Vec<String> = item
                .files()
                .into_iter()
                .map(|file| file.path)
                .filter(|path| !path.is_empty())
                .collect();
            if paths.is_empty() {
                return Err("文件条目无路径".to_string());
            }
            paths
        }
        _ => return Err("仅历史文件或图片支持拖拽".to_string()),
    };
    Ok(paths)
}

/// 对历史图片缓存执行当前所选引擎的本地 OCR。
#[tauri::command]
pub async fn history_ocr(state: State<'_, SharedState>, id: i64) -> Result<String, String> {
    let path = {
        let item = item_by_id(state.inner(), id)?;
        ocr_image_path(&item)?
    };
    let engine = state.lock().unwrap_or_else(|p| p.into_inner()).settings.ocr_engine.clone();
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        if engine == "windows" {
            native::ocr_image(&path)
        } else {
            crate::ocr_engines::recognize_image(&engine, &path)
        }
    })
        .await
        .map_err(|error| format!("OCR 任务执行失败: {error}"))?
}

pub(crate) fn ocr_png(engine: &str, png: &[u8]) -> Result<String, String> {
    if engine == "windows" {
        native::ocr_png(png)
    } else {
        crate::ocr_engines::recognize_png(engine, png)
    }
}

/// 将历史文件或图片以 Win32 OLE `CF_HDROP` 拖出到资源管理器等目标。
#[tauri::command]
pub async fn history_drag_out(app: tauri::AppHandle, state: State<'_, SharedState>, id: i64) -> Result<(), String> {
    let paths = {
        let item = item_by_id(state.inner(), id)?;
        drag_paths_for_item(&item)?
    };
    drop(state);
    // OLE uses the initiating window's input queue throughout the native drag loop.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || { let _ = sender.send(native::drag_paths(&paths)); })
        .map_err(|error| error.to_string())?;
    receiver.await.map_err(|error| format!("拖拽任务执行失败: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::files_meta::{self, ClipboardFileInfo};
    use crate::history::{HistoryItem, ORIGIN_LOCAL, TYPE_IMAGE, TYPE_TEXT};

    fn item(entry_type: &str) -> HistoryItem {
        HistoryItem {
            id: 1,
            server_id: None,
            entry_type: entry_type.to_string(),
            text: None,
            html: None,
            image_path: None,
            image_ref: None,
            file_paths_json: None,
            content_hash: None,
            device_id: "fixture".to_string(),
            device_name: None,
            source_app_name: None,
            source_app_path: None,
            source_app_icon: None,
            created_at_ticks: 0,
            origin: ORIGIN_LOCAL,
            starred: false,
            remark: None,
            oversized: false,
        }
    }

    #[test]
    fn ocr_uses_only_image_cache_path() {
        let mut image = item(TYPE_IMAGE);
        image.image_path = Some(r"C:\fixture\cache\sample.png".to_string());
        assert_eq!(
            ocr_image_path(&image).unwrap(),
            r"C:\fixture\cache\sample.png"
        );

        let text = item(TYPE_TEXT);
        assert!(ocr_image_path(&text).is_err());
    }

    #[test]
    fn drag_paths_cover_image_and_file_entries() {
        let mut image = item(TYPE_IMAGE);
        image.image_path = Some(r"C:\fixture\cache\sample.png".to_string());
        assert_eq!(
            drag_paths_for_item(&image).unwrap(),
            vec![r"C:\fixture\cache\sample.png".to_string()]
        );

        let mut files = item(TYPE_FILE);
        files.file_paths_json = Some(files_meta::serialize(&[
            ClipboardFileInfo {
                path: r"C:\fixture\a.txt".to_string(),
                name: "a.txt".to_string(),
                is_directory: false,
                size_bytes: 1,
            },
            ClipboardFileInfo {
                path: r"C:\fixture\folder".to_string(),
                name: "folder".to_string(),
                is_directory: true,
                size_bytes: 0,
            },
        ]));
        assert_eq!(
            drag_paths_for_item(&files).unwrap(),
            vec![
                r"C:\fixture\a.txt".to_string(),
                r"C:\fixture\folder".to_string()
            ]
        );
    }

    #[test]
    fn text_entry_has_no_drag_payload() {
        assert!(drag_paths_for_item(&item(TYPE_TEXT)).is_err());
    }
}
