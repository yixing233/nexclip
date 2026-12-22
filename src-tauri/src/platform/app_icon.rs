//! Windows Shell 来源图标。仅在后台线程中查询 Shell 和生成 PNG。

use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::PathBuf;

use windows::core::{Owned, PCWSTR};
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, GdiFlush, SelectObject, BITMAPINFO,
    BITMAPINFOHEADER, DIB_RGB_COLORS,
};
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::{
    SHDefExtractIconW, SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
};
use windows::Win32::UI::WindowsAndMessaging::{DrawIconEx, DI_NORMAL, HICON};

// 16 CSS px 在 200% 缩放下仍有足够像素。
const SIZE: i32 = 32;

fn icon_path(executable_path: &str) -> Option<PathBuf> {
    let meta = fs::metadata(executable_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    // 提取算法版本、路径和程序版本共同决定 URL，WebView 可直接缓存每一版。
    let key = format!(
        "{}:{}:{}",
        executable_path.to_lowercase(),
        meta.last_write_time(),
        meta.file_size()
    );
    let hash = crate::clipboard::hash::hash_bytes(key.as_bytes());
    let base = std::env::var_os("LOCALAPPDATA").unwrap_or_else(|| ".".into());
    Some(
        PathBuf::from(base)
            .join("NexClip")
            .join("app_icons")
            .join(format!("v2_{hash}.png")),
    )
}

/// 捕获线程只检查缓存，解码与 Shell 调用留给后台。
pub fn cached(executable_path: &str) -> Option<String> {
    let target = icon_path(executable_path)?;
    target
        .is_file()
        .then(|| target.to_string_lossy().into_owned())
}

pub fn get_or_create(executable_path: &str) -> Option<String> {
    let target = icon_path(executable_path)?;
    if !valid_icon(&target) {
        let png = extract_icon_png(executable_path)?;
        fs::create_dir_all(target.parent()?).ok()?;
        // 启动回填与新捕获可能同时提取，读者只能看到完整 PNG。
        let temp = target.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        if fs::write(&temp, png)
            .and_then(|_| fs::rename(&temp, &target))
            .is_err()
        {
            let _ = fs::remove_file(&temp);
            if !valid_icon(&target) {
                return None;
            }
        }
    }
    Some(target.to_string_lossy().into_owned())
}

fn valid_icon(path: &std::path::Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).is_ok_and(|img| {
        img.width() == SIZE as u32
            && img.height() == SIZE as u32
            && img.to_rgba8().pixels().any(|px| px[3] != 0)
    })
}

fn extract_icon_png(executable_path: &str) -> Option<Vec<u8>> {
    let wide: Vec<u16> = executable_path.encode_utf16().chain([0]).collect();
    let path = PCWSTR(wide.as_ptr());
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let mut info = SHFILEINFOW::default();
        let shell_icon = (initialized.is_ok() || initialized == RPC_E_CHANGED_MODE)
            && SHGetFileInfoW(
                path,
                Default::default(),
                Some(&mut info),
                std::mem::size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            ) != 0;
        let icon = Owned::new(info.hIcon);
        if initialized.is_ok() {
            CoUninitialize();
        }
        if shell_icon && !icon.is_invalid() {
            if let Some(png) = hicon_to_png(*icon) {
                return Some(png);
            }
        }

        // Shell 查询或绘制失败时，尝试程序内嵌的图标资源。
        let mut fallback = HICON::default();
        let status = SHDefExtractIconW(path, 0, 0, Some(&mut fallback), None, SIZE as u32);
        let fallback = Owned::new(fallback);
        if status.is_err() || fallback.is_invalid() {
            return None;
        }
        hicon_to_png(*fallback)
    }
}

/// 让 Windows 合成 Alpha 或 AND/XOR 遮罩。上下两块分别使用黑、白背景。
unsafe fn hicon_to_png(icon: HICON) -> Option<Vec<u8>> {
    let img = icon_image(icon, SIZE)?;
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png).ok()?;
    Some(buf.into_inner())
}

/// 快照当前鼠标指针，坐标扣除热点。系统拥有 hCursor，只释放 GetIconInfo 返回的位图。
pub fn cursor_image() -> Option<(image::RgbaImage, i32, i32)> {
    use windows::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, ICONINFO};
    use windows::Win32::Graphics::Gdi::{BITMAP, GetObjectW};
    unsafe {
        let mut cursor = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
        GetCursorInfo(&mut cursor).ok()?;
        if cursor.flags != CURSOR_SHOWING { return None; }
        let icon = HICON(cursor.hCursor.0);
        let mut info = ICONINFO::default();
        GetIconInfo(icon, &mut info).ok()?;
        let _mask = Owned::new(info.hbmMask);
        let _color = Owned::new(info.hbmColor);
        let mut bitmap = BITMAP::default();
        GetObjectW(info.hbmMask, std::mem::size_of::<BITMAP>() as i32, Some((&mut bitmap as *mut BITMAP).cast()));
        if !(1..=512).contains(&bitmap.bmWidth) { return None; }
        Some((icon_image(icon, bitmap.bmWidth)?, cursor.ptScreenPos.x - info.xHotspot as i32,
              cursor.ptScreenPos.y - info.yHotspot as i32))
    }
}

unsafe fn icon_image(icon: HICON, size: i32) -> Option<image::RgbaImage> {
    let frame_bytes = (size * size * 4) as usize;
    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = size;
    info.bmiHeader.biHeight = -2 * size;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;

    let mut bits = std::ptr::null_mut();
    let bitmap =
        Owned::new(CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0).ok()?);
    if bits.is_null() {
        return None;
    }
    let pixels = bits.cast::<u8>();
    pixels.write_bytes(0, frame_bytes);
    pixels.add(frame_bytes).write_bytes(255, frame_bytes);

    let dc = CreateCompatibleDC(None);
    if dc.is_invalid() {
        return None;
    }
    let previous = SelectObject(dc, *bitmap);
    let rendered = !previous.is_invalid()
        && DrawIconEx(dc, 0, 0, icon, size, size, 0, None, DI_NORMAL).is_ok()
        && DrawIconEx(dc, 0, size, icon, size, size, 0, None, DI_NORMAL).is_ok();
    let flushed = GdiFlush().as_bool();
    if !previous.is_invalid() {
        let _ = SelectObject(dc, previous);
    }
    let _ = DeleteDC(dc);
    if !rendered || !flushed {
        return None;
    }

    // DIB 为 32bpp、行宽四字节对齐，bitmap 持有内存直到 PNG 编码完成。
    let frames = std::slice::from_raw_parts(pixels, 2 * frame_bytes);
    let (black, white) = frames.split_at(frame_bytes);
    let mut img = image::RgbaImage::new(size as u32, size as u32);
    for ((out, dark), light) in img
        .pixels_mut()
        .zip(black.chunks_exact(4))
        .zip(white.chunks_exact(4))
    {
        *out = straight_rgba(dark, light);
    }
    if img.pixels().all(|px| px[3] == 0) {
        return None;
    }
    Some(img)
}

fn straight_rgba(black: &[u8], white: &[u8]) -> image::Rgba<u8> {
    // 白底与黑底的同一通道之差等于 255 - Alpha。黑底像素为预乘 BGRA。
    let alpha = 255 - white[1].saturating_sub(black[1]);
    if alpha == 0 {
        return image::Rgba([0; 4]);
    }
    let unpremultiply = |c: u8| {
        let a = u16::from(alpha);
        ((u16::from(c) * 255 + a / 2) / a).min(255) as u8
    };
    image::Rgba([
        unpremultiply(black[2]),
        unpremultiply(black[1]),
        unpremultiply(black[0]),
        alpha,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_and_translucent_edges_produce_straight_rgba() {
        assert_eq!(straight_rgba(&[0; 4], &[255; 4]).0, [0; 4]);
        assert_eq!(straight_rgba(&[0; 4], &[0; 4]).0, [0, 0, 0, 255]);
        assert_eq!(
            straight_rgba(&[0, 64, 128, 0], &[127, 191, 255, 0]).0,
            [255, 128, 0, 128]
        );
    }

    #[test]
    fn windows_executable_yields_visible_png() {
        let exe = std::env::current_exe().unwrap();
        let png = extract_icon_png(exe.to_str().unwrap()).unwrap();
        let image = image::load_from_memory(&png).unwrap().into_rgba8();
        assert_eq!(image.dimensions(), (32, 32));
        assert!(image.pixels().any(|pixel| pixel[3] != 0));
    }
}
