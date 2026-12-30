use super::{item_by_id, SharedState};
use base64::Engine;
use std::io::Write;
use std::path::Path;
use tokio::sync::{Mutex, Semaphore};

// Bound decoding and coalesce concurrent preview/copy requests without holding AppState over I/O.
static SLOTS: [Mutex<()>; 16] = [const { Mutex::const_new(()) }; 16];
static THUMBNAILS: Semaphore = Semaphore::const_new(2);

pub(super) async fn resolve(
    state: &SharedState,
    id: i64,
    thumbnail: bool,
) -> Result<String, String> {
    let session = crate::sync::engine::session_id();
    let _permit = if thumbnail {
        Some(THUMBNAILS.acquire().await.map_err(|e| e.to_string())?)
    } else {
        None
    };
    let _slot = SLOTS[id as usize % SLOTS.len()].lock().await;
    let item = item_by_id(state, id)?;
    if item.entry_type != "Image" {
        return Err("该条目不是图片".into());
    }
    let path = if let Some(path) = item.image_path.filter(|p| Path::new(p).is_file()) {
        path
    } else {
        let reference = item
            .image_ref
            .filter(|r| !r.is_empty())
            .ok_or("图片缓存缺失")?;
        let server_id = item.server_id.ok_or("图片缺少远端记录")?;
        let (server, device, token, storage) = {
            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
            if session != crate::sync::engine::session_id() {
                return Err("同步服务器已切换".into());
            }
            let s = &guard.settings;
            if !s.is_paired || s.auth_token.is_empty() {
                return Err("请先连接同步服务器".into());
            }
            (
                s.server_url.clone(),
                s.device_id.clone(),
                s.auth_token.clone(),
                s.storage_dir.clone(),
            )
        };
        let (bytes, small) =
            crate::sync::api::fetch_image(&server, &device, &token, &reference, thumbnail)
                .await
                .map_err(|e| format!("图片下载失败: {e}"))?
                .ok_or("图片在服务端已不存在")?;
        if session != crate::sync::engine::session_id() {
            return Err("同步服务器已切换".into());
        }
        if small {
            if !thumbnail {
                return Err("未收到原图".into());
            }
            return Ok(format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ));
        }
        let state = state.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let hash = crate::clipboard::hash::hash_bytes(&bytes);
            if item
                .content_hash
                .as_ref()
                .is_some_and(|h| !h.eq_ignore_ascii_case(&hash))
            {
                return Err("图片内容与历史记录不符".to_string());
            }
            let dir = crate::settings::resolve_storage_dir(&storage).join("images");
            let path = dir.join(format!("{hash}.png"));
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let mut staged = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
            staged.write_all(&bytes).map_err(|e| e.to_string())?;
            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
            let current = guard.history.find_by_id(id).map_err(|e| e.to_string())?;
            if session != crate::sync::engine::session_id()
                || guard.settings.storage_dir != storage
                || guard.settings.server_url != server
                || guard.settings.auth_token != token
                || !current.is_some_and(|row| {
                    row.server_id == Some(server_id) && row.image_ref.as_ref() == Some(&reference)
                })
            {
                return Err("图片记录已变更".into());
            }
            if !path.is_file() {
                staged.persist(&path).map_err(|e| e.to_string())?;
            }
            let path = path.to_string_lossy().into_owned();
            guard
                .history
                .restore_remote_image_cache(server_id, &hash, &path)
                .map_err(|e| e.to_string())?;
            Ok(path)
        })
        .await
        .map_err(|e| e.to_string())??
    };
    if !thumbnail {
        return Ok(path);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let source = Path::new(&path);
        let thumbnail = source.with_extension("thumb.png");
        if !thumbnail.exists() {
            let image = image::open(source).map_err(|e| e.to_string())?;
            image
                .thumbnail(320, 160)
                .save(&thumbnail)
                .map_err(|e| e.to_string())?;
        }
        Ok(thumbnail.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}
