//! 在 src-tauri 目录执行 cargo run --example package_icon，将应用标志打包为 Windows 多尺寸图标。
use std::path::Path;

use ico::{IconDir, IconDirEntry, IconImage, ResourceType};
use image::imageops::FilterType;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let logo = image::open(root.join("../public/app-icon.png"))?;
    let mut icons = IconDir::new(ResourceType::Icon);
    for size in [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 80, 96, 128, 256] {
        let mut frame = logo
            .resize_exact(size, size, FilterType::Lanczos3)
            .into_rgba8();
        // 按目标尺寸应用原托盘的抗锯齿圆角，避免小尺寸缩放时四角漏色。
        let half = size as f32 * 0.5;
        let radius = half * 0.5;
        for (x, y, pixel) in frame.enumerate_pixels_mut() {
            let distance = |p: u32| ((p as f32 + 0.5 - half).abs() - (half - radius)).max(0.0);
            let coverage = (radius + 0.5 - distance(x).hypot(distance(y))).clamp(0.0, 1.0);
            pixel[3] = (pixel[3] as f32 * coverage).round() as u8;
        }
        let icon = IconImage::from_rgba_data(size, size, frame.into_raw());
        icons.add_entry(IconDirEntry::encode_as_png(&icon)?);
    }
    let mut bytes = Vec::new();
    icons.write(&mut bytes)?;
    std::fs::write(root.join("icons/icon.ico"), bytes)?;
    Ok(())
}
