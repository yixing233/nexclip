//! 手动长截图。只观察用户选定的区域，截图热键确认复制，Esc 取消。
use std::sync::Mutex;
use std::time::Duration;

use image::RgbaImage;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::{capture_is_current, FrozenFrame};

const MAX_HEIGHT: u32 = 20_000;
const MAX_BYTES: usize = 256 * 1024 * 1024;
type Region = (u32, u32, u32, u32);

struct Job {
    revision: u64,
    monitor_id: u32,
    finish: bool,
}

static ACTIVE: Mutex<Option<Job>> = Mutex::new(None);

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
enum Status {
    Tracking,
    Unaligned,
    Limit,
    Unavailable,
    Saving,
    CopyFailed,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
struct Progress {
    revision: u64,
    height: u32,
    status: Status,
}

pub(super) fn finish_if_scrolling() -> bool {
    let mut active = ACTIVE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(job) = active.as_mut() {
        job.finish = true;
        return true;
    }
    false
}

pub(super) fn cancel(revision: u64) -> Option<u32> {
    ACTIVE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take_if(|job| job.revision == revision)
        .map(|job| job.monitor_id)
}

pub fn start(
    app: AppHandle,
    revision: u64,
    mut frame: FrozenFrame,
    rect: Region,
) -> Result<(), String> {
    let monitor_id = frame.monitor_id;
    let label = format!("overlay-{monitor_id}");
    let window = app.get_webview_window(&label).ok_or("找不到截图窗口")?;
    let origin = (frame.x, frame.y);
    {
        let mut active = ACTIVE.lock().unwrap_or_else(|p| p.into_inner());
        if !capture_is_current(revision) || active.is_some() {
            return Err("截图会话已变更".into());
        }
        *active = Some(Job {
            revision,
            monitor_id,
            finish: false,
        });
    }
    if let Err(e) = super::overlay::passthrough(&window, true) {
        cancel(revision);
        return Err(e);
    }
    // 全屏选区无法避开提示条，采集时排除覆盖窗本身。
    if let Err(e) = window.set_content_protected(true) {
        log::warn!("长截图无法排除提示条: {e}");
    }
    std::thread::Builder::new()
        .name("manual-scroll".into())
        .spawn(move || {
            let first = super::crop_rgba(&frame, rect).expect("validated capture region");
            let source_path = frame.source_path.take();
            drop(frame);
            run(&app, &label, revision, origin, rect, Stitch::new(first), source_path);
        })
        .map_err(|e| {
            cancel(revision);
            let _ = window.set_content_protected(false);
            let _ = super::overlay::passthrough(&window, false);
            format!("启动长截图失败: {e}")
        })?;
    Ok(())
}

// HMONITOR 留在采集线程。热插拔后若原区域不可用，等显示器恢复再继续。
fn capture(origin: (i32, i32), rect: Region) -> Option<RgbaImage> {
    let (x, y, width, height) = rect;
    let monitor = xcap::Monitor::from_point(origin.0 + x as i32, origin.1 + y as i32).ok()?;
    if (monitor.x().ok()?, monitor.y().ok()?) != origin {
        return None;
    }
    let mut image = monitor.capture_region(x, y, width, height).ok()?;
    super::force_opaque(&mut image);
    Some(image)
}

fn run(
    app: &AppHandle,
    label: &str,
    revision: u64,
    origin: (i32, i32),
    rect: Region,
    mut stitch: Stitch,
    source_path: Option<String>,
) {
    let mut last = None;
    let mut report = |height, status| {
        let progress = Progress {
            revision,
            height,
            status,
        };
        if last != Some(progress) {
            let _ = app.emit_to(label, "scroll:progress", progress);
            last = Some(progress);
        }
    };
    let mut delay = 100;
    let mut retry_copy = false;
    loop {
        std::thread::sleep(Duration::from_millis(delay));
        let finish = {
            let mut active = ACTIVE.lock().unwrap_or_else(|p| p.into_inner());
            let Some(job) = active.as_mut().filter(|j| j.revision == revision) else {
                return;
            };
            std::mem::take(&mut job.finish)
        };
        if !capture_is_current(revision) {
            return;
        }
        // 确认时额外采一帧，避免漏掉刚滚出的最后几行。写入失败后重试同一张长图。
        if !retry_copy && !stitch.full {
            let before = stitch.height();
            let status =
                capture(origin, rect).map_or(Status::Unavailable, |region| stitch.update(region));
            report(stitch.height(), status);
            delay = if stitch.height() != before {
                75
            } else if status == Status::Unavailable {
                400
            } else {
                140
            };
        }
        if !finish {
            continue;
        }
        if !capture_is_current(revision) {
            return;
        }
        report(stitch.height(), Status::Saving);
        let limit = crate::capture_options(app).output_max_edge;
        let result = stitch.output_payload(limit, source_path.clone())
            .and_then(|payload| {
                if !capture_is_current(revision) {
                    return Err("截图已取消".into());
                }
                crate::platform::writer::submit(payload, 8000)
            });
        if !capture_is_current(revision) {
            return;
        }
        match result {
            Ok(()) => {
                log::info!("手动长截图已复制，高度 {}px", stitch.height());
                super::end_session_internal(app);
                return;
            }
            Err(e) => {
                log::warn!("长截图复制失败: {e}");
                retry_copy = true;
                report(stitch.height(), Status::CopyFailed);
            }
        }
    }
}

// 只保留已拼接的像素和最后一次对齐的行特征。暂停、向上回滚、跨页都不移动基准。
struct Stitch {
    pixels: Vec<u8>,
    width: u32,
    rows: Vec<u64>,
    full: bool,
}

impl Stitch {
    fn new(first: RgbaImage) -> Self {
        let rows = signatures(&first);
        Self {
            width: first.width(),
            pixels: first.into_raw(),
            rows,
            full: false,
        }
    }

    fn height(&self) -> u32 {
        (self.pixels.len() / (self.width as usize * 4)) as u32
    }

    fn output_payload(&mut self, limit: u32, source_path: Option<String>) -> Result<crate::platform::writer::WritePayload, String> {
        let height = self.height();
        let (w, h) = super::output_dimensions(self.width, height, limit, true);
        if w == self.width {
            return super::clipboard_payload(&self.pixels, w, h, source_path);
        }
        // Borrow the stitched allocation for resizing and keep it for a possible copy retry.
        let original = RgbaImage::from_raw(self.width, height, std::mem::take(&mut self.pixels))
            .expect("stitch stores complete RGBA rows");
        let original = image::DynamicImage::ImageRgba8(original);
        let scaled = super::resize_output(&original, w, h);
        self.pixels = original.into_bytes();
        super::clipboard_payload(&scaled, w, h, source_path)
    }

    fn update(&mut self, frame: RgbaImage) -> Status {
        if self.full {
            return Status::Limit;
        }
        if frame.dimensions() != (self.width, self.rows.len() as u32) {
            return Status::Unavailable;
        }
        let rows = signatures(&frame);
        if rows == self.rows {
            return Status::Tracking;
        }
        let Some(shift) = downward_shift(&self.rows, &rows) else {
            return Status::Unaligned;
        };
        let stride = self.width as usize * 4;
        let remaining = (MAX_HEIGHT.saturating_sub(self.height()) as usize)
            .min(MAX_BYTES.saturating_sub(self.pixels.len()) / stride);
        let count = shift.min(remaining);
        let start = (rows.len() - shift) * stride;
        if self.pixels.try_reserve(count * stride).is_err() {
            self.full = true;
            return Status::Limit;
        }
        self.pixels
            .extend_from_slice(&frame.as_raw()[start..start + count * stride]);
        self.rows = rows;
        self.full = count == remaining;
        if self.full {
            Status::Limit
        } else {
            Status::Tracking
        }
    }
}

// 分散采样 RGB，保留同色文字行之间的差异，忽略最右侧常见的滚动条。
fn signatures(image: &RgbaImage) -> Vec<u64> {
    let width = image.width() as usize;
    let span = width - (width / 20).min(20);
    image
        .as_raw()
        .chunks_exact(width * 4)
        .map(|row| {
            let mut hash = 0u64;
            for x in (0..span).step_by((span / 96).max(1)) {
                let i = x * 4;
                let rgb = u32::from_le_bytes([row[i], row[i + 1], row[i + 2], 0]);
                hash = hash.wrapping_mul(16777619) ^ u64::from(rgb);
            }
            hash
        })
        .collect()
}

fn downward_shift(previous: &[u64], next: &[u64]) -> Option<usize> {
    let height = previous.len();
    // 至少有一段可辨认的共同内容，避免把两页间的纯色空白误当作重叠。
    let min_overlap = (height / 6).max(8);
    for shift in 1..=height.saturating_sub(min_overlap) {
        let overlap = height - shift;
        let allowed = overlap / 15;
        let mut misses = 0;
        let mut changed = 0;
        for i in 0..overlap {
            if previous[i + shift] != next[i] {
                misses += 1;
                if misses > allowed {
                    break;
                }
            } else if previous[i] != next[i] {
                changed += 1;
            }
        }
        if misses <= allowed
            && changed >= 3
            && changed > misses
            && next[..overlap]
                .windows(2)
                .filter(|w| w[0] != w[1])
                .take(3)
                .count()
                == 3
        {
            return Some(shift);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn page(y: u32, h: u32) -> RgbaImage {
        RgbaImage::from_fn(20, h, |x, row| {
            let [a, b, c, _] = (y + row).to_le_bytes();
            image::Rgba([a, b, c ^ x as u8, 255])
        })
    }

    #[test]
    fn output_scales_by_width_and_keeps_the_full_stitch_for_retries() {
        let mut stitch = Stitch::new(page(0, 120));
        let result = stitch.output_payload(10, Some("Editor.exe".into())).unwrap();
        let crate::platform::writer::WritePayload::Screenshot { png, dib, source_path } = result else {
            panic!("expected screenshot");
        };
        assert_eq!(image::load_from_memory(&png).unwrap().into_rgba8().dimensions(), (10, 60));
        assert_eq!(dib.unwrap().len(), 40 + 10 * 60 * 4);
        assert_eq!(source_path.as_deref(), Some("Editor.exe"));
        assert_eq!(stitch.pixels, page(0, 120).into_raw());
    }

    #[test]
    fn pause_and_missing_overlap_keep_last_good_frame() {
        let mut stitch = Stitch::new(page(0, 120));
        for _ in 0..50 {
            assert_eq!(stitch.update(page(0, 120)), Status::Tracking);
        }
        assert_eq!(stitch.update(page(45, 120)), Status::Tracking);
        assert_eq!(stitch.update(page(25, 120)), Status::Unaligned);
        assert_eq!(stitch.update(page(600, 120)), Status::Unaligned);
        assert_eq!(stitch.update(page(45, 119)), Status::Unavailable);
        assert_eq!(stitch.update(page(100, 120)), Status::Tracking);
        assert_eq!(stitch.pixels, page(0, 220).into_raw());
    }

    #[test]
    fn tall_view_and_more_than_25_updates_do_not_end_capture() {
        let mut stitch = Stitch::new(page(0, 1500));
        for i in 1..=32 {
            assert_eq!(stitch.update(page(i * 24, 1500)), Status::Tracking);
        }
        assert_eq!(stitch.pixels, page(0, 1500 + 32 * 24).into_raw());
    }

    #[test]
    fn repeated_blank_rows_do_not_produce_a_seam() {
        let blank = RgbaImage::new(40, 100);
        let mut stitch = Stitch::new(blank.clone());
        let mut changed = blank;
        changed.put_pixel(23, 90, image::Rgba([255; 4]));
        assert_eq!(stitch.update(changed), Status::Unaligned);
        assert_eq!(stitch.height(), 100);
    }

    #[test]
    fn height_limit_preserves_the_partial_result_until_confirmed() {
        let mut stitch = Stitch::new(page(0, 2500));
        for i in 1..=18 {
            stitch.update(page(i * 1000, 2500));
        }
        assert_eq!(stitch.update(page(19000, 2500)), Status::Limit);
        assert_eq!(stitch.pixels, page(0, MAX_HEIGHT).into_raw());
    }

    #[test]
    fn cancelled_job_cannot_finish_or_cancel_the_next_session() {
        let revision = 41;
        *ACTIVE.lock().unwrap() = Some(Job {
            revision,
            monitor_id: 2,
            finish: false,
        });
        assert!(finish_if_scrolling());
        assert!(ACTIVE.lock().unwrap().as_ref().unwrap().finish);
        assert_eq!(cancel(revision - 1), None);
        assert_eq!(cancel(revision), Some(2));
        assert!(!finish_if_scrolling());
    }
}
