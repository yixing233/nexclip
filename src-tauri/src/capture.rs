//! 剪贴板捕获管线:监听回调 → 读取 → 入库 → 广播。
//!
//! 与旧版 ClipboardMonitor 的捕获分支一致:文件只记元数据(绝不读内容/上传)、
//! 图片超 4096px 缩放、超 10MB 只存本地不同步(Phase 3)、
//! 重复内容 TouchByHash 置顶而非新增。

use std::path::PathBuf;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter};

use crate::clipboard::files_meta as file_meta;
use crate::clipboard::hash;
use crate::history::{now_ticks, HistoryItem, TouchResult, ORIGIN_LOCAL, TYPE_FILE, TYPE_IMAGE, TYPE_TEXT};
use crate::platform::{monitor, writer};
use crate::platform::monitor::{CapturedCopy, CopyKind};
use crate::AppState;

static SOURCE_ICON_JOBS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn replay_payload(
    recent: &CapturedCopy,
    fresh: HistoryItem,
    rich_text_enabled: bool,
) -> Result<writer::WritePayload, String> {
    // Some bridges send the same stale update twice. Never keep fighting a writer.
    if recent.restores >= 2 {
        return Err("已达到单次复制的恢复上限".into());
    }
    match &recent.kind {
        CopyKind::Text { rich, line_ending } => {
            let mut text = fresh.text.ok_or("缺少原始文本")?;
            text.push_str(line_ending);
            Ok(writer::WritePayload::Text {
                text,
                html: fresh.html.filter(|_| *rich && rich_text_enabled),
            })
        }
        CopyKind::Image { screenshot } => {
            let path = fresh.image_path.ok_or("缺少原图缓存")?;
            let png = std::fs::read(path).map_err(|e| e.to_string())?;
            // A downscaled preview also uses the original hash in its filename.
            if hash::hash_bytes(&png) != recent.hash {
                return Err("缓存与原图不一致".into());
            }
            Ok(if *screenshot {
                writer::WritePayload::Screenshot { png }
            } else {
                writer::WritePayload::Image { png }
            })
        }
    }
}

/// Check for an ownerless echo before touch_result changes the order and queues an upload.
fn handle_replay(state: &Mutex<AppState>, seq: u32, incoming: &HistoryItem) -> bool {
    let Some(mut recent) = monitor::copy_before_unowned_update(seq) else { return false };
    if incoming.content_hash.as_ref() == Some(&recent.hash) {
        if matches!(recent.kind, CopyKind::Image { .. }) || recent.restores > 0 {
            // A same-image echo needs no clipboard write. Keep the original deadline.
            monitor::mark_captured_with_copy(seq, Some(recent));
            log::info!("已忽略无来源的相同内容回写(seq={seq})");
            return true;
        }
        return false;
    }
    let (fresh, rich_text_enabled) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        let matched = guard.history.copy_before_replay(recent.id, recent.ticks, &recent.hash, incoming)
            .inspect_err(|e| log::warn!("检查剪贴板回写失败: {e}"));
        let Ok(Some(fresh)) = matched else { return false };
        (fresh, guard.settings.rich_text_enabled)
    };
    monitor::capture_stage(seq, "restore-replayed-copy");
    // Release AppState before disk access, format conversion and the sequence-checked write.
    match replay_payload(&recent, fresh, rich_text_enabled)
        .and_then(|payload| writer::restore_if_unchanged(payload, seq))
    {
        Ok(written_seq) => {
            recent.restores += 1;
            log::info!("已恢复被无来源回写覆盖的内容(seq={seq}, 次数={})", recent.restores);
            monitor::mark_captured_with_copy(written_seq, Some(recent));
        }
        Err(e) => {
            log::warn!("跳过无来源旧内容，恢复未完成(seq={seq}): {e}");
            monitor::mark_captured_with_copy(seq, Some(recent));
        }
    }
    true
}

/// 捕获入口(剪贴板捕获工作线程内调用)。
pub fn capture(app: &AppHandle, state: &Arc<Mutex<AppState>>, seq: u32) {
    let (
        monitor_enabled,
        app_filter_enabled,
        custom_filter,
        device_id,
        storage_dir,
        max_entries,
        dev_name,
        rich_text_enabled,
        sensitive_clear_enabled,
        sensitive_clear_delay_seconds,
    ) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.settings.monitor_enabled,
            guard.settings.app_filter_enabled,
            guard.settings.custom_filtered_processes.clone(),
            guard.settings.device_id.clone(),
            crate::settings::resolve_storage_dir(&guard.settings.storage_dir),
            guard.settings.max_history,
            guard.settings.device_name.clone(),
            guard.settings.rich_text_enabled,
            guard.settings.sensitive_clear_enabled,
            guard.settings.sensitive_clear_delay_seconds,
        )
    };
    if !crate::privacy::effective_monitor_enabled(monitor_enabled) {
        monitor::mark_captured(seq);
        return;
    }

    monitor::capture_stage(seq, "read-clipboard");
    let filter = app_filter_enabled.then_some(custom_filter.as_slice());
    let read = monitor::read_for_capture(seq, filter, rich_text_enabled);
    let (owner_path, (text, html, files, png)) = match read {
        monitor::CaptureRead::Content { owner_path, data } => (owner_path, data),
        monitor::CaptureRead::Ignored => {
            monitor::mark_captured(seq);
            return;
        }
        monitor::CaptureRead::Retry => {
            monitor::retry_capture(seq);
            return;
        }
    };
    if unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() } != seq {
        return;
    }
    if writer::is_history_write(seq) {
        monitor::mark_captured(seq);
        return;
    }
    if sensitive_clear_enabled && files.is_empty() && png.is_none() {
        if let Some(value) = text.as_deref() {
            let normalized = value.trim_end_matches(['\r', '\n']);
            if !normalized.is_empty()
                && crate::privacy::is_sensitive_clipboard_text(normalized)
            {
                let delay_seconds =
                    crate::settings::normalize_sensitive_clear_delay_seconds(
                        sensitive_clear_delay_seconds,
                    );
                crate::privacy::schedule_sensitive_clear(
                    seq,
                    normalized.to_string(),
                    std::time::Duration::from_secs(delay_seconds),
                );
                monitor::mark_captured(seq);
                log::info!(
                    "敏感剪贴板文本已跳过历史、同步与直达卡片，并计划 {} 秒后清除(seq={}, {} 字节)",
                    delay_seconds,
                    seq,
                    normalized.len()
                );
                return;
            }
        }
    }
    // 注意:这里**不**记账序列号。序列号必须等到确认产出有效条目之后再记账 ——
    // 否则中间任何一步 return(空内容/未知格式/文件路径异常)都会让这份内容
    // 被永久跳过,直到剪贴板再次变化才恢复(旧版 ClipboardMonitor 同款约束)。

    let now_ticks = now_ticks();
    // 缓存命中立即使用;首次 Shell 图标提取不阻塞条目和来源信息刷新。
    let source_icon = owner_path
        .as_deref()
        .and_then(crate::platform::app_icon::cached);
    // 文本/文件条目共用的来源字段(两个分支都要用,提前算一次)
    let src_name = owner_process_name(&owner_path);
    // 构造文件条目(CF_HDROP 与「文本形式的路径列表」共用)
    let make_file_item = |metas: Vec<file_meta::ClipboardFileInfo>| -> HistoryItem {
        let h = file_meta::compute_hash(&metas);
        HistoryItem {
            id: 0,
            server_id: None,
            entry_type: TYPE_FILE.into(),
            text: None,
            html: None,
            image_path: None, // 文件条目必须保持 NULL(清理会删除该列指向的文件)
            image_ref: None,
            file_paths_json: Some(file_meta::serialize(&metas)),
            content_hash: if h.is_empty() { None } else { Some(h) },
            device_id: device_id.clone(),
            device_name: Some(dev_name.clone()),
            source_app_name: src_name.clone(),
            source_app_path: owner_path.clone(),
            source_app_icon: source_icon.clone(),
            created_at_ticks: now_ticks,
            origin: ORIGIN_LOCAL,
            starred: false,
            remark: None,
            oversized: false,
        }
    };
    monitor::capture_stage(seq, "process-content");
    let item = match (&png, &files, &text) {
        // 文件条目:只记元数据,绝不读文件内容
        (_, paths, _) if !paths.is_empty() => {
            // 路径字符串本身就是条目内容:stat 失败(owner 持有期间/网络盘断开)
            // 也要记录,只是大小缺失填 0。真正复制过文件就必须出现在列表里。
            // 与旧版一致:跳过虚拟条目(压缩包内文件、邮件附件等没有本地路径的项),
            // 它们无法在资源管理器中还原;stat 失败不跳过(大小填 0 即可)。
            let metas: Vec<file_meta::ClipboardFileInfo> = paths
                .iter()
                .filter(|p| !p.trim().is_empty())
                .map(|p| file_meta::info_from_path(p))
                .collect();
            if metas.is_empty() {
                log::warn!("剪贴板文件格式存在但没有可用的本地路径,跳过本次捕获");
                return;
            }
            make_file_item(metas)
        }
        // 图片条目
        (Some(png), _, _) => {
            // Identity belongs to the original content, not a potentially shared preview.
            let hash = hash::hash_bytes(png);
            let mut image = HistoryItem {
                id: 0,
                server_id: None,
                entry_type: TYPE_IMAGE.into(),
                text: None,
                html: None,
                image_path: None,
                image_ref: None,
                file_paths_json: None,
                content_hash: Some(hash.clone()),
                device_id: device_id.clone(),
                device_name: Some(dev_name.clone()),
                source_app_name: src_name.clone(),
                source_app_path: owner_path.clone(),
                source_app_icon: source_icon.clone(),
                created_at_ticks: now_ticks,
                origin: ORIGIN_LOCAL,
                starred: false,
                remark: None,
                oversized: false,
            };
            // Reject echoes before decoding or writing the cache.
            if owner_path.is_none() && handle_replay(state, seq, &image) {
                return;
            }
            let (encoded, oversized) = match process_image(png) {
                Ok(result) => result,
                Err(e) => { log::warn!("图片处理失败: {e}"); return; }
            };
            image.oversized = oversized;
            if let Some(bytes) = encoded {
                let dir = storage_dir.join("images");
                let _ = std::fs::create_dir_all(&dir);
                let path = dir.join(format!("{hash}.png"));
                if !path.exists() && std::fs::write(&path, &bytes).is_err() {
                    log::warn!("图片缓存写入失败");
                    return;
                }
                image.image_path = Some(path.to_string_lossy().into_owned());
            }
            image
        }
        // 文本条目(含富文本 HTML)
        (_, _, Some(text)) => {
            let text = text.trim_end_matches(['\r', '\n']).to_string();
            if text.is_empty() {
                return;
            }
            // 文本就是文本:路径文本、代码、URL 一律按文本条目入库。
            // 只有 CF_HDROP(资源管理器里真正 Ctrl+C 复制文件)才算文件条目。
            let h = hash::hash_text(&text, html.as_deref());
            HistoryItem {
                id: 0,
                server_id: None,
                entry_type: TYPE_TEXT.into(),
                text: Some(text),
                html: html.clone(),
                image_path: None,
                image_ref: None,
                file_paths_json: None,
                content_hash: Some(h),
                device_id: device_id.clone(),
                device_name: Some(dev_name.clone()),
                source_app_name: src_name.clone(),
                source_app_path: owner_path.clone(),
                source_app_icon: source_icon.clone(),
                created_at_ticks: now_ticks,
                origin: ORIGIN_LOCAL,
                starred: false,
                remark: None,
                oversized: false,
            }
        }
        _ => return,
    };

    if unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() } != seq {
        return;
    }
    monitor::capture_stage(seq, "store-history");

    if owner_path.is_none() && item.entry_type == TYPE_TEXT && handle_replay(state, seq, &item) {
        return;
    }

    let (touched, entry_id) = {
        let guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() } != seq {
            return;
        }
        let stored = guard.history.touch_result(&item).and_then(|result| match result {
            TouchResult::Updated(id) => Ok((true, id)),
            TouchResult::Older => Ok((true, 0)),
            TouchResult::Missing => {
                let id = guard.history.insert_local(&item)?;
                guard.history.set_max_entries(max_entries);
                Ok((false, id))
            }
        });
        match stored {
            Ok(result) => result,
            Err(e) => {
                log::error!("历史入库失败: {e}");
                return;
            }
        }
    };
    // 入库成功(含去重置顶)后才确认序列号;读取/入库失败留给轮询重试。
    let kind = match (item.entry_type.as_str(), &text, &item.text) {
        (TYPE_TEXT, Some(raw), Some(stored)) if owner_path.is_some() => Some(CopyKind::Text {
            rich: item.html.is_some(),
            line_ending: raw[stored.len()..].to_owned(),
        }),
        (TYPE_IMAGE, _, _) => {
            let screenshot = monitor::is_our_screenshot();
            (screenshot || owner_path.is_some()).then_some(CopyKind::Image { screenshot })
        }
        _ => None,
    };
    let recent = kind.zip(item.content_hash.as_ref()).filter(|_| entry_id > 0)
        .map(|(kind, hash)| CapturedCopy {
            id: entry_id,
            ticks: item.created_at_ticks,
            hash: hash.clone(),
            kind,
            captured_at: std::time::Instant::now(),
            restores: 0,
        });
    monitor::mark_captured_with_copy(seq, recent);
    let changed_kind = if touched { "touch" } else { "insert" };

    if entry_id > 0 && item.should_sync_capture() {
        crate::sync::engine::submit_upload(entry_id);
    }

    // 智能直达 toast(仅文本;命中规则才弹)
    if item.entry_type == "Text" {
        if let Some(t) = &item.text {
            crate::show_smart_toast(app, state, t);
        }
    }

    log::info!("捕获入库({changed_kind}): {}", match (&png, &files, &text) {
        (Some(_), _, _) => "[图片]".into(),
        (_, f, _) if !f.is_empty() => format!("[文件×{}]", f.len()),
        (_, _, Some(t)) => format!("[文本 {} 字节]", t.len()),
        _ => "[空]".into(),
    });
    // 广播给所有窗口(弹窗列表置顶刷新;完整 DTO,前端卡片可直接渲染)
    let _ = app.emit("clipboard-changed", ());
    if source_icon.is_none() {
        if let Some(path) = owner_path {
            schedule_source_icon(app, state, path);
        }
    }
}

fn schedule_source_icon(app: &AppHandle, state: &Arc<Mutex<AppState>>, path: String) {
    if !SOURCE_ICON_JOBS.lock().unwrap_or_else(|p| p.into_inner())
        .get_or_insert_with(HashSet::new).insert(path.clone()) {
        return;
    }
    let app = app.clone();
    let state = state.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(icon) = crate::platform::app_icon::get_or_create(&path) {
            let updated = state.lock().unwrap_or_else(|p| p.into_inner())
                .history.set_source_icon_for_path(&path, &icon).unwrap_or(0);
            if updated > 0 {
                let _ = app.emit("clipboard-changed", ());
            }
        }
        if let Some(jobs) = SOURCE_ICON_JOBS.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            jobs.remove(&path);
        }
    });
}

/// 图片同步上限(与旧版 ImageCodec.MaxImageBytes 一致)。
pub(crate) const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// 长边硬上限(与旧版一致)。
const MAX_IMAGE_SIDE: u32 = 4096;
/// 超限降采样的最小长边;到这一步仍超限就放弃本地预览。
const MIN_OVERSIZE_SIDE: u32 = 512;

fn encode_png(img: &image::DynamicImage) -> Option<Vec<u8>> {
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png).ok()?;
    Some(buf.into_inner())
}

/// 返回 (可用的本地 PNG 字节, 是否超限)。
/// 超限但降采样成功时返回 (Some(降采样), true);降不出来返回 (None, true)。
fn process_image(png: &[u8]) -> Result<(Option<Vec<u8>>, bool), String> {
    let img = image::load_from_memory(png).map_err(|e| e.to_string())?;
    let original_oversized = png.len() > MAX_IMAGE_BYTES;
    let (w, h) = (img.width(), img.height());
    if !original_oversized && w <= MAX_IMAGE_SIDE && h <= MAX_IMAGE_SIDE {
        return Ok((Some(png.to_vec()), false));
    }
    let resized = if w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE {
        let scale = MAX_IMAGE_SIDE as f64 / w.max(h) as f64;
        let nw = ((w as f64 * scale) as u32).max(1);
        let nh = ((h as f64 * scale) as u32).max(1);
        img.resize(nw, nh, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let bytes = encode_png(&resized).ok_or("图片编码失败")?;
    if bytes.len() <= MAX_IMAGE_BYTES {
        return Ok((Some(bytes), original_oversized));
    }
    // 超过字节上限:继续等比减半,直到能生成可看的本地预览。
    let mut current = resized;
    loop {
        let (cw, ch) = (current.width(), current.height());
        if cw.max(ch) <= MIN_OVERSIZE_SIDE {
            break;
        }
        let nw = (cw / 2).max(1);
        let nh = (ch / 2).max(1);
        current = current.resize(nw, nh, image::imageops::FilterType::Triangle);
        if let Some(small) = encode_png(&current) {
            if small.len() <= MAX_IMAGE_BYTES {
                log::info!(
                    "图片超过 {MAX_IMAGE_BYTES} 字节,已降采样到 {nw}x{nh} 作为本地预览(不同步)"
                );
                return Ok((Some(small), true));
            }
        }
    }
    log::warn!("图片超过 {MAX_IMAGE_BYTES} 字节且降采样后仍超限,仅记录条目、不生成预览");
    Ok((None, true))
}

fn owner_process_name(path: &Option<String>) -> Option<String> {
    path.as_ref().map(|p| {
        PathBuf::from(p)
            .file_stem()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| p.clone())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_recovers_only_original_bytes_and_preserves_the_copy_format() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("capture.png");
        let png = encode_png(&image::DynamicImage::new_rgba8(3, 2)).unwrap();
        std::fs::write(&path, &png).unwrap();
        let mut recent = CapturedCopy {
            id: 2, ticks: 20, hash: hash::hash_bytes(&png),
            kind: CopyKind::Image { screenshot: true },
            captured_at: std::time::Instant::now(), restores: 0,
        };
        let mut fresh = HistoryItem {
            id: recent.id, server_id: None, entry_type: TYPE_IMAGE.into(),
            text: None, html: None, image_path: Some(path.to_string_lossy().into_owned()),
            image_ref: None, file_paths_json: None, content_hash: Some(recent.hash.clone()),
            device_id: "PC".into(), device_name: None, source_app_name: None,
            source_app_path: None, source_app_icon: None, created_at_ticks: recent.ticks,
            origin: ORIGIN_LOCAL, starred: false, remark: None, oversized: false,
        };
        assert!(matches!(replay_payload(&recent, fresh.clone(), true).unwrap(),
            writer::WritePayload::Screenshot { png: bytes } if bytes == png));
        recent.kind = CopyKind::Image { screenshot: false };
        assert!(matches!(replay_payload(&recent, fresh.clone(), true).unwrap(),
            writer::WritePayload::Image { png: bytes } if bytes == png));
        std::fs::write(&path, b"preview").unwrap();
        assert!(replay_payload(&recent, fresh.clone(), true).is_err());
        fresh.image_path = None;
        assert!(replay_payload(&recent, fresh.clone(), true).is_err());

        fresh.entry_type = TYPE_TEXT.into();
        fresh.text = Some("fresh".into());
        fresh.html = Some("<b>fresh</b>".into());
        recent.kind = CopyKind::Text { rich: true, line_ending: "\r\n".into() };
        recent.restores = 1;
        for enabled in [true, false] {
            assert!(matches!(replay_payload(&recent, fresh.clone(), enabled).unwrap(),
                writer::WritePayload::Text { text, html }
                if text == "fresh\r\n" && html.is_some() == enabled));
        }
        recent.restores = 2;
        assert!(replay_payload(&recent, fresh, true).is_err());
    }

    /// 构造高噪声图,确保 PNG 编码超过 10MB,再验证降采样后的预览与超限标记。
    #[test]
    fn oversized_image_is_downscaled_and_flagged() {
        let side = 2600u32;
        let mut img = image::RgbaImage::new(side, side);
        for (x, y, px) in img.enumerate_pixels_mut() {
            // 高频噪声几乎无法压缩,编码后体积会明显超过 10MB。
            px.0 = [
                (x.wrapping_mul(31) ^ y.wrapping_mul(17)) as u8,
                (x.wrapping_mul(7) ^ y.wrapping_mul(53)) as u8,
                (x.wrapping_mul(97) ^ y.wrapping_mul(11)) as u8,
                255,
            ];
        }
        let png = encode_png(&image::DynamicImage::ImageRgba8(img)).expect("编码失败");
        assert!(
            png.len() > MAX_IMAGE_BYTES,
            "测试图应超过上限,实际 {} 字节",
            png.len()
        );

        let (preview, oversized) = process_image(&png).unwrap();
        assert!(oversized, "超过 10MB 必须标记为 oversized");
        let preview = preview.expect("应能降采样出本地预览");
        assert!(preview.len() <= MAX_IMAGE_BYTES);
        let decoded = image::load_from_memory(&preview).expect("预览应可解码");
        assert!(decoded.width().max(decoded.height()) <= MAX_IMAGE_SIDE);
    }

    #[test]
    fn small_image_is_not_oversized() {
        let img = image::RgbaImage::from_pixel(32, 32, image::Rgba([255, 0, 0, 255]));
        let png = encode_png(&image::DynamicImage::ImageRgba8(img)).unwrap();
        let (preview, oversized) = process_image(&png).unwrap();
        assert!(!oversized);
        assert_eq!(preview.unwrap(), png);
    }

    #[test]
    fn original_size_limit_survives_recompression() {
        let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([255, 0, 0, 255]));
        let mut png = encode_png(&image::DynamicImage::ImageRgba8(img)).unwrap();
        png.resize(MAX_IMAGE_BYTES + 1, 0);
        let (preview, oversized) = process_image(&png).unwrap();
        assert!(oversized);
        assert!(preview.unwrap().len() < MAX_IMAGE_BYTES);
    }

    #[test]
    fn invalid_image_is_rejected() {
        assert!(process_image(b"broken png").is_err());
    }
}
