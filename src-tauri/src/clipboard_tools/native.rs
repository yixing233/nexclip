//! Windows 原生实现：Windows.Media.Ocr 与 OLE `IDataObject`/`IDropSource`。

use super::{OcrLine, OcrResult};
use std::mem::ManuallyDrop;
use std::path::Path;

use windows::core::{implement, Error, HRESULT, HSTRING};
use windows::Globalization::Language;
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform,
    ColorManagementMode, ExifOrientationMode, SoftwareBitmap,
};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::FileAccessMode;
use windows::Storage::Streams::{
    DataWriter, FileRandomAccessStream, InMemoryRandomAccessStream,
};
use windows::Win32::Foundation::{
    GlobalFree, BOOL, DATA_S_SAMEFORMATETC, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP,
    DRAGDROP_S_USEDEFAULTCURSORS, DV_E_DVASPECT, DV_E_FORMATETC, DV_E_LINDEX, DV_E_TYMED,
    E_INVALIDARG, E_NOTIMPL, E_OUTOFMEMORY, OLE_E_ADVISENOTSUPPORTED, RPC_E_CHANGED_MODE, S_OK,
};
use windows::Win32::System::Com::{
    IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA, DATADIR_GET,
    DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, OleUninitialize, CF_HDROP,
    DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::Shell::SHCreateStdEnumFmtEtc;

const DROPFILES_HEADER_SIZE: u32 = 20;
const OCR_PNG_PIXEL_BUDGET: u64 = 6_000_000;
const OCR_PNG_MAX_SCALE: f64 = 2.0;

pub(crate) fn ocr_image(path: &str) -> Result<OcrResult, String> {
    if !Path::new(path).is_file() {
        return Err("图片缓存文件不存在".to_string());
    }

    with_ro_initialized(|| ocr_image_inner(path))
}

pub(crate) fn ocr_png(png: &[u8]) -> Result<OcrResult, String> {
    if png.is_empty() {
        return Err("OCR 图片为空".to_string());
    }
    if png.len() > u32::MAX as usize {
        return Err("OCR 图片超过 WinRT 缓冲区上限".to_string());
    }

    with_ro_initialized(|| ocr_png_inner(png))
}

fn with_ro_initialized<T>(
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    unsafe {
        let initialized = match RoInitialize(RO_INIT_MULTITHREADED) {
            Ok(()) => true,
            Err(error) if error.code() == RPC_E_CHANGED_MODE => false,
            Err(error) => return Err(format!("初始化 WinRT 失败: {error}")),
        };
        let result = operation();
        if initialized {
            RoUninitialize();
        }
        result
    }
}

fn ocr_image_inner(path: &str) -> Result<OcrResult, String> {
    let wide_path = HSTRING::from(path);
    let stream = FileRandomAccessStream::OpenAsync(&wide_path, FileAccessMode::Read)
        .and_then(|operation| operation.get())
        .map_err(|error| format!("打开图片缓存失败: {error}"))?;
    let decoder = BitmapDecoder::CreateAsync(&stream)
        .and_then(|operation| operation.get())
        .map_err(|error| format!("解码图片失败: {error}"))?;
    let result = ocr_decoder_inner(&decoder, false, false);
    let _ = stream.Close();
    result
}

fn ocr_png_inner(png: &[u8]) -> Result<OcrResult, String> {
    let stream = InMemoryRandomAccessStream::new()
        .map_err(|error| format!("创建 OCR 内存流失败: {error}"))?;
    let output = stream
        .GetOutputStreamAt(0)
        .map_err(|error| format!("打开 OCR 内存输出流失败: {error}"))?;
    let writer = DataWriter::CreateDataWriter(&output)
        .map_err(|error| format!("创建 OCR 数据写入器失败: {error}"))?;
    writer
        .WriteBytes(png)
        .map_err(|error| format!("写入 OCR 图片数据失败: {error}"))?;
    writer
        .StoreAsync()
        .and_then(|operation| operation.get())
        .map_err(|error| format!("提交 OCR 内存流数据失败: {error}"))?;
    let _ = writer.DetachStream();
    let _ = writer.Close();
    stream
        .Seek(0)
        .map_err(|error| format!("重置 OCR 内存流位置失败: {error}"))?;
    let decoder = BitmapDecoder::CreateAsync(&stream)
        .and_then(|operation| operation.get())
        .map_err(|error| format!("解码 OCR PNG 失败: {error}"))?;
    let result = ocr_decoder_inner(&decoder, true, true);
    let _ = stream.Close();
    result
}

fn ocr_decoder_inner(
    decoder: &BitmapDecoder,
    enhance_png: bool,
    allow_code_mode: bool,
) -> Result<OcrResult, String> {
    let width = decoder
        .PixelWidth()
        .map_err(|error| format!("读取图片宽度失败: {error}"))?;
    let height = decoder
        .PixelHeight()
        .map_err(|error| format!("读取图片高度失败: {error}"))?;
    if width == 0 || height == 0 {
        return Err("图片尺寸无效".to_string());
    }

    let max_dimension = OcrEngine::MaxImageDimension().unwrap_or(4096).max(1);
    let (scaled_width, scaled_height) = if enhance_png {
        ocr_dimensions(width, height, max_dimension)
    } else {
        scaled_dimensions(width, height, max_dimension)
    };

    let bitmap = if scaled_width != width || scaled_height != height {
        let transform =
            BitmapTransform::new().map_err(|error| format!("创建 OCR 缩放变换失败: {error}"))?;
        transform
            .SetScaledWidth(scaled_width)
            .map_err(|error| format!("设置 OCR 宽度失败: {error}"))?;
        transform
            .SetScaledHeight(scaled_height)
            .map_err(|error| format!("设置 OCR 高度失败: {error}"))?;
        transform
            .SetInterpolationMode(BitmapInterpolationMode::Fant)
            .map_err(|error| format!("设置 OCR 插值模式失败: {error}"))?;
        decoder
            .GetSoftwareBitmapTransformedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Premultiplied,
                &transform,
                ExifOrientationMode::RespectExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )
            .and_then(|operation| operation.get())
            .map_err(|error| format!("缩放 OCR 图片失败: {error}"))?
    } else {
        decoder
            .GetSoftwareBitmapAsync()
            .and_then(|operation| operation.get())
            .map_err(|error| format!("生成 OCR 位图失败: {error}"))?
    };

    let result = recognize_decoder_bitmap(&bitmap, allow_code_mode);
    let _ = bitmap.Close();
    result
}

fn recognize_decoder_bitmap(
    bitmap: &SoftwareBitmap,
    allow_code_mode: bool,
) -> Result<OcrResult, String> {
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|error| format!("Windows OCR 引擎不可用: {error}"))?;
    let mut result = recognize_bitmap(&engine, bitmap)?;
    if !allow_code_mode || !should_try_code_ocr(&result.text) {
        return Ok(result);
    }

    normalize_code_result(&mut result);
    if let Some(english_engine) = try_create_english_ocr_engine() {
        if let Ok(mut english) = recognize_bitmap(&english_engine, bitmap) {
            normalize_code_result(&mut english);
            if !english.text.is_empty()
                && code_quality_score(&english.text) >= code_quality_score(&result.text)
            {
                return Ok(english);
            }
        }
    }
    Ok(result)
}

fn recognize_bitmap(engine: &OcrEngine, bitmap: &SoftwareBitmap) -> Result<OcrResult, String> {
    let result = engine
        .RecognizeAsync(bitmap)
        .and_then(|operation| operation.get())
        .map_err(|error| format!("OCR 识别失败: {error}"))?;

    let lines = result
        .Lines()
        .map_err(|error| format!("读取 OCR 行失败: {error}"))?;
    let count = lines
        .Size()
        .map_err(|error| format!("读取 OCR 行数失败: {error}"))?;
    let mut output = Vec::with_capacity(count as usize);
    let mut boxes = Vec::with_capacity(count as usize);
    let size = (
        bitmap.PixelWidth().unwrap_or(0) as u32,
        bitmap.PixelHeight().unwrap_or(0) as u32,
    );
    for index in 0..count {
        let line = lines
            .GetAt(index)
            .map_err(|error| format!("读取 OCR 行失败: {error}"))?;
        let text = line
            .Text()
            .map_err(|error| format!("读取 OCR 文本失败: {error}"))?
            .to_string_lossy();
        if let Ok(words) = line.Words() {
            let points = (0..words.Size().unwrap_or(0))
                .filter_map(|i| words.GetAt(i).and_then(|word| word.BoundingRect()).ok())
                .flat_map(|r| {
                    [
                        (r.X as f64, r.Y as f64),
                        ((r.X + r.Width) as f64, (r.Y + r.Height) as f64),
                    ]
                });
            boxes.extend(OcrLine::from_points(&text, points, size));
        }
        output.push(text);
    }
    Ok(OcrResult::new(output.join("\n"), boxes))
}

fn try_create_english_ocr_engine() -> Option<OcrEngine> {
    let languages = OcrEngine::AvailableRecognizerLanguages().ok()?;
    let count = languages.Size().ok()?;
    let mut english_fallback = None;
    for index in 0..count {
        let language: Language = match languages.GetAt(index) {
            Ok(language) => language,
            Err(_) => continue,
        };
        let tag = match language.LanguageTag() {
            Ok(tag) => tag.to_string_lossy(),
            Err(_) => continue,
        };
        if !is_english_language_tag(&tag) {
            continue;
        }
        if tag.eq_ignore_ascii_case("en-US") {
            if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&language) {
                return Some(engine);
            }
            continue;
        }
        if english_fallback.is_none() {
            english_fallback = Some(language);
        }
    }
    english_fallback.and_then(|language| OcrEngine::TryCreateFromLanguage(&language).ok())
}

fn is_english_language_tag(tag: &str) -> bool {
    let normalized = tag.trim().replace('_', "-").to_ascii_lowercase();
    normalized == "en" || normalized.starts_with("en-")
}

fn should_try_code_ocr(text: &str) -> bool {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return false;
    }
    let code_lines = lines.iter().filter(|line| is_code_like_line(line)).count();
    if code_lines == 0 {
        return false;
    }

    let normalized = normalize_fullwidth_ascii(text);
    let mut ascii_signal = 0usize;
    let mut cjk_noise = 0usize;
    for ch in normalized.chars() {
        if ch.is_ascii_alphanumeric() || is_code_punctuation(ch) {
            ascii_signal += 1;
        } else if is_cjk_or_cjk_punctuation(ch) {
            cjk_noise += 1;
        }
    }
    if ascii_signal < 6 || cjk_noise > ascii_signal {
        return false;
    }
    if code_lines == lines.len() {
        return lines.len() >= 2 || cjk_noise == 0 || cjk_noise * 5 <= ascii_signal;
    }
    code_lines * 2 >= lines.len() && ascii_signal >= cjk_noise * 2
}

fn is_code_like_line(line: &str) -> bool {
    let normalized = normalize_fullwidth_ascii(line);
    if is_strong_hex_line(&normalized) {
        return true;
    }

    let mut ascii_alnum = 0usize;
    let mut strong_markers = 0usize;
    let mut cjk_noise = 0usize;
    let mut valid_hex = 0usize;
    let mut hex_compatible = 0usize;
    for ch in normalized.chars() {
        if ch.is_ascii_alphanumeric() {
            ascii_alnum += 1;
            if ch.is_ascii_hexdigit() {
                valid_hex += 1;
                hex_compatible += 1;
            } else if is_hex_confusable(ch) {
                hex_compatible += 1;
            }
        } else if ch.is_ascii_punctuation() {
            if is_strong_code_marker(ch) {
                strong_markers += 1;
            }
        } else if is_cjk_or_cjk_punctuation(ch) {
            cjk_noise += 1;
        }
    }
    if cjk_noise > ascii_alnum {
        return false;
    }
    if cjk_noise > 0
        && valid_hex >= 8
        && hex_compatible * 2 >= ascii_alnum
        && ascii_alnum >= cjk_noise
    {
        return true;
    }
    if strong_markers >= 2 && ascii_alnum >= 2 {
        return true;
    }
    if strong_markers >= 1
        && ascii_alnum >= 4
        && normalized.chars().any(|ch| matches!(ch, '=' | ';' | '{' | '}' | '[' | ']'))
    {
        return true;
    }
    strong_markers >= 1
        && ascii_alnum >= 8
        && !normalized.chars().any(char::is_whitespace)
}

fn is_strong_hex_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }

    let mut ascii_alnum = 0usize;
    let mut valid_hex = 0usize;
    let mut hex_compatible = 0usize;
    let mut cjk_noise = 0usize;
    let mut other = 0usize;
    for ch in trimmed.chars() {
        if ch.is_whitespace() || is_hex_separator(ch) {
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            ascii_alnum += 1;
            if ch.is_ascii_hexdigit() {
                valid_hex += 1;
                hex_compatible += 1;
            } else if is_hex_confusable(ch) {
                hex_compatible += 1;
            }
        } else if is_cjk_or_cjk_punctuation(ch) {
            cjk_noise += 1;
        } else {
            other += 1;
        }
    }
    if valid_hex < 8 || hex_compatible < 8 {
        return false;
    }
    let total_signal = ascii_alnum + cjk_noise + other;
    if total_signal == 0 || hex_compatible * 3 < total_signal * 2 {
        return false;
    }
    if ascii_alnum < cjk_noise {
        return false;
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.len() <= 1 {
        return true;
    }
    if tokens
        .iter()
        .any(|token| token.chars().filter(|ch| !is_hex_separator(*ch)).count() >= 8)
    {
        return true;
    }
    let lengths: Vec<usize> = tokens
        .iter()
        .map(|token| token.chars().filter(|ch| !is_hex_separator(*ch)).count())
        .collect();
    lengths.iter().all(|length| *length >= 2)
        && lengths.windows(2).all(|pair| pair[0] == pair[1])
}

fn normalize_code_ocr_text(text: &str) -> String {
    text.lines()
        .map(|line| {
            let normalized = normalize_fullwidth_ascii(line);
            if is_strong_hex_line(&normalized) {
                normalize_hex_line(&normalized)
            } else if is_code_like_line(&normalized) {
                normalized
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn normalize_hex_line(line: &str) -> String {
    let mut cleaned = String::with_capacity(line.len());
    for ch in line.chars() {
        if is_cjk_or_cjk_punctuation(ch) {
            continue;
        }
        if let Some(digit) = hex_confusable_to_digit(ch) {
            cleaned.push(digit);
        } else {
            cleaned.push(ch);
        }
    }
    cleaned
        .trim_matches(|ch: char| ch.is_whitespace() || is_hex_separator(ch))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn normalize_code_result(result: &mut OcrResult) {
    result.text = normalize_code_ocr_text(&result.text).trim().into();
    for line in &mut result.lines {
        line.text = normalize_code_ocr_text(&line.text);
    }
    result.lines.retain(|l| !l.text.trim().is_empty());
}

fn code_quality_score(text: &str) -> i64 {
    let normalized = normalize_fullwidth_ascii(text);
    let mut score = 0i64;
    for ch in normalized.chars() {
        if ch.is_ascii_alphanumeric() {
            score += 2;
        } else if is_code_punctuation(ch) {
            score += 1;
        } else if ch.is_ascii_whitespace() {
            continue;
        } else if is_cjk_or_cjk_punctuation(ch) {
            score -= 6;
        } else {
            score -= 2;
        }
    }
    for line in normalized.lines() {
        if is_strong_hex_line(line) {
            score += 8;
        }
    }
    score
}

fn normalize_fullwidth_ascii(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            '\u{3000}' => ' ',
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
            _ => ch,
        })
        .collect()
}

fn is_code_punctuation(ch: char) -> bool {
    matches!(
        ch,
        '{' | '}'
            | '['
            | ']'
            | '('
            | ')'
            | '<'
            | '>'
            | '='
            | ';'
            | ':'
            | ','
            | '.'
            | '_'
            | '-'
            | '+'
            | '/'
            | '\\'
            | '|'
            | '&'
            | '*'
            | '#'
            | '$'
            | '%'
            | '^'
            | '~'
            | '!'
            | '?'
            | '"'
            | '\''
            | '`'
    )
}

fn is_strong_code_marker(ch: char) -> bool {
    matches!(
        ch,
        '{' | '}'
            | '['
            | ']'
            | '='
            | ';'
            | '<'
            | '>'
            | '_'
            | '/'
            | '\\'
            | '|'
            | '&'
            | '*'
            | '+'
            | '#'
            | '$'
            | '%'
            | '^'
            | '~'
    )
}

fn is_hex_separator(ch: char) -> bool {
    matches!(ch, '-' | ':' | '_' | ',' | '.' | '/' | ';' | '|')
}

fn is_hex_confusable(ch: char) -> bool {
    matches!(
        ch,
        'O' | 'o' | 'I' | 'l' | 'S' | 's' | 'G' | 'g' | 'Z' | 'z' | 'Q' | 'q'
    )
}

fn hex_confusable_to_digit(ch: char) -> Option<char> {
    match ch {
        'O' | 'o' | 'Q' => Some('0'),
        'I' | 'l' => Some('1'),
        'Z' | 'z' => Some('2'),
        'S' | 's' => Some('5'),
        'G' | 'g' => Some('6'),
        'q' => Some('9'),
        _ => None,
    }
}

fn is_cjk_or_cjk_punctuation(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0xFF00..=0xFFEF
    )
}

fn scaled_dimensions(width: u32, height: u32, max_dimension: u32) -> (u32, u32) {
    if width == 0 || height == 0 || max_dimension == 0 {
        return (width, height);
    }
    if width <= max_dimension && height <= max_dimension {
        return (width, height);
    }
    if width >= height {
        let scaled_height =
            ((height as u64 * max_dimension as u64 + width as u64 / 2) / width as u64).max(1);
        (max_dimension, scaled_height as u32)
    } else {
        let scaled_width =
            ((width as u64 * max_dimension as u64 + height as u64 / 2) / height as u64).max(1);
        (scaled_width as u32, max_dimension)
    }
}

fn ocr_dimensions(width: u32, height: u32, max_dimension: u32) -> (u32, u32) {
    let (scaled_width, scaled_height) = scaled_dimensions(width, height, max_dimension);
    if scaled_width == 0 || scaled_height == 0 || max_dimension == 0 {
        return (scaled_width, scaled_height);
    }

    let scaled_width_f64 = scaled_width as f64;
    let scaled_height_f64 = scaled_height as f64;
    let longest_side = scaled_width_f64.max(scaled_height_f64);
    let scale_limit = OCR_PNG_MAX_SCALE.min(max_dimension as f64 / longest_side);
    if scale_limit <= 1.0 {
        return (scaled_width, scaled_height);
    }

    let pixel_scale = (OCR_PNG_PIXEL_BUDGET as f64 / (scaled_width_f64 * scaled_height_f64)).sqrt();
    let scale = scale_limit.min(pixel_scale);
    if scale <= 1.0 {
        return (scaled_width, scaled_height);
    }

    let enhanced_width = (scaled_width_f64 * scale).floor().max(1.0) as u32;
    let enhanced_height = (scaled_height_f64 * scale).floor().max(1.0) as u32;
    (enhanced_width, enhanced_height)
}

fn hdrop_format() -> FORMATETC {
    FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: std::ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    }
}

fn validate_hdrop_format(format: *const FORMATETC) -> HRESULT {
    if format.is_null() {
        return E_INVALIDARG;
    }
    let format = unsafe { &*format };
    if format.cfFormat != CF_HDROP.0 {
        return DV_E_FORMATETC;
    }
    if format.dwAspect != DVASPECT_CONTENT.0 {
        return DV_E_DVASPECT;
    }
    if format.lindex != -1 {
        return DV_E_LINDEX;
    }
    if format.tymed & TYMED_HGLOBAL.0 as u32 == 0 {
        return DV_E_TYMED;
    }
    S_OK
}

fn hdrop_bytes(paths: &[String]) -> Result<Vec<u8>, String> {
    if paths.is_empty() {
        return Err("没有可拖出的路径".to_string());
    }
    let mut buffer = Vec::with_capacity(DROPFILES_HEADER_SIZE as usize + paths.len() * 260);
    buffer.extend_from_slice(&DROPFILES_HEADER_SIZE.to_le_bytes());
    buffer.extend_from_slice(&0i32.to_le_bytes());
    buffer.extend_from_slice(&0i32.to_le_bytes());
    buffer.extend_from_slice(&0u32.to_le_bytes());
    buffer.extend_from_slice(&1u32.to_le_bytes());
    for path in paths {
        if path.is_empty() || path.contains('\0') {
            return Err("拖拽路径无效".to_string());
        }
        for code_unit in path.encode_utf16() {
            buffer.extend_from_slice(&code_unit.to_le_bytes());
        }
        buffer.extend_from_slice(&0u16.to_le_bytes());
    }
    buffer.extend_from_slice(&0u16.to_le_bytes());
    Ok(buffer)
}

#[implement(IDataObject)]
struct FileDropData {
    bytes: Vec<u8>,
}

#[allow(non_snake_case)]
impl IDataObject_Impl for FileDropData_Impl {
    fn GetData(&self, pformatetcin: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        let status = validate_hdrop_format(pformatetcin);
        if status.is_err() {
            return Err(Error::from(status));
        }

        let hglobal =
            unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, self.bytes.len().max(1))? };
        let pointer = unsafe { GlobalLock(hglobal) };
        if pointer.is_null() {
            unsafe {
                let _ = GlobalFree(hglobal);
            }
            return Err(E_OUTOFMEMORY.into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(
                self.bytes.as_ptr(),
                pointer.cast::<u8>(),
                self.bytes.len(),
            );
            let _ = GlobalUnlock(hglobal);
        }

        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: hglobal },
            pUnkForRelease: ManuallyDrop::new(None),
        })
    }

    fn GetDataHere(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *mut STGMEDIUM,
    ) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
        validate_hdrop_format(pformatetc)
    }

    fn GetCanonicalFormatEtc(
        &self,
        pformatectin: *const FORMATETC,
        pformatectout: *mut FORMATETC,
    ) -> HRESULT {
        if pformatectin.is_null() || pformatectout.is_null() {
            return E_INVALIDARG;
        }
        unsafe {
            *pformatectout = *pformatectin;
        }
        DATA_S_SAMEFORMATETC
    }

    fn SetData(
        &self,
        _pformatetc: *const FORMATETC,
        _pmedium: *const STGMEDIUM,
        _frelease: BOOL,
    ) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn EnumFormatEtc(&self, dwdirection: u32) -> windows::core::Result<IEnumFORMATETC> {
        if dwdirection != DATADIR_GET.0 as u32 {
            return Err(E_NOTIMPL.into());
        }
        let formats = [hdrop_format()];
        unsafe { SHCreateStdEnumFmtEtc(&formats) }.map_err(Into::into)
    }

    fn DAdvise(
        &self,
        _pformatetc: *const FORMATETC,
        _advf: u32,
        _padvsink: Option<&IAdviseSink>,
    ) -> windows::core::Result<u32> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn DUnadvise(&self, _dwconnection: u32) -> windows::core::Result<()> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
}

#[implement(IDropSource)]
struct FileDropSource;

#[allow(non_snake_case)]
impl IDropSource_Impl for FileDropSource_Impl {
    fn QueryContinueDrag(&self, fescapepressed: BOOL, grfkeystate: MODIFIERKEYS_FLAGS) -> HRESULT {
        if fescapepressed.as_bool() {
            DRAGDROP_S_CANCEL
        } else if grfkeystate.0 & MK_LBUTTON.0 == 0 {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

struct OleGuard;

impl Drop for OleGuard {
    fn drop(&mut self) {
        unsafe {
            OleUninitialize();
        }
    }
}

pub(crate) fn drag_paths(paths: &[String]) -> Result<(), String> {
    let alive: Vec<String> = paths
        .iter()
        .filter(|path| !path.is_empty() && Path::new(path.as_str()).exists())
        .cloned()
        .collect();
    if alive.is_empty() {
        return Err("原文件已全部不存在".to_string());
    }
    let bytes = hdrop_bytes(&alive)?;

    unsafe {
        OleInitialize(None).map_err(|error| format!("初始化 OLE 失败: {error}"))?;
        let _ole = OleGuard;

        let data_object: IDataObject = FileDropData { bytes }.into();
        let drop_source: IDropSource = FileDropSource.into();
        let mut effect = DROPEFFECT_NONE;
        let result = DoDragDrop(&data_object, &drop_source, DROPEFFECT_COPY, &mut effect);
        result
            .ok()
            .map_err(|error| format!("OLE 拖拽失败: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::size_of;
    use windows::Win32::System::Ole::ReleaseStgMedium;
    use windows::Win32::UI::Shell::{DragQueryFileW, DROPFILES, HDROP};

    #[test]
    fn dropfiles_header_matches_win32_layout() {
        assert_eq!(size_of::<DROPFILES>(), DROPFILES_HEADER_SIZE as usize);
    }

    #[test]
    fn hdrop_bytes_are_wide_double_null_terminated() {
        let paths = vec![r"C:\fixture\图片.png".to_string()];
        let bytes = hdrop_bytes(&paths).unwrap();
        assert_eq!(&bytes[..4], &20u32.to_le_bytes());
        assert_eq!(&bytes[16..20], &1u32.to_le_bytes());
        let wide: Vec<u16> = bytes[20..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        let expected: Vec<u16> = paths[0].encode_utf16().chain([0, 0]).collect();
        assert_eq!(wide, expected);
    }

    #[test]
    fn scaled_dimensions_preserve_aspect_ratio() {
        assert_eq!(scaled_dimensions(800, 600, 4096), (800, 600));
        assert_eq!(scaled_dimensions(8192, 4096, 4096), (4096, 2048));
        assert_eq!(scaled_dimensions(1000, 5000, 4096), (819, 4096));
    }

    #[test]
    fn ocr_dimensions_enlarge_small_png() {
        assert_eq!(ocr_dimensions(800, 600, 4096), (1600, 1200));
        assert_eq!(ocr_dimensions(3000, 1000, 4096), (4096, 1365));
    }

    #[test]
    fn ocr_dimensions_respect_pixel_budget_for_large_png() {
        let (width, height) = ocr_dimensions(2000, 1500, 4096);
        assert_eq!((width, height), (2828, 2121));
        assert!(u64::from(width) * u64::from(height) <= OCR_PNG_PIXEL_BUDGET);
    }

    #[test]
    fn data_object_returns_hdrop_medium() {
        let paths = vec![r"C:\fixture\sample.txt".to_string()];
        let data: IDataObject = FileDropData {
            bytes: hdrop_bytes(&paths).unwrap(),
        }
        .into();
        let format = hdrop_format();
        assert_eq!(unsafe { data.QueryGetData(&format) }, S_OK);

        let mut medium = unsafe { data.GetData(&format) }.unwrap();
        let hdrop = HDROP(unsafe { medium.u.hGlobal.0 });
        let count = unsafe { DragQueryFileW(hdrop, u32::MAX, None) };
        assert_eq!(count, 1);
        let length = unsafe { DragQueryFileW(hdrop, 0, None) } as usize;
        let mut buffer = vec![0u16; length + 1];
        unsafe {
            DragQueryFileW(hdrop, 0, Some(&mut buffer));
            ReleaseStgMedium(&mut medium);
        }
        assert_eq!(String::from_utf16_lossy(&buffer[..length]), paths[0]);
    }

    #[test]
    fn drop_source_reports_cancel_and_drop() {
        let source: IDropSource = FileDropSource.into();
        assert_eq!(unsafe { source.QueryContinueDrag(BOOL(0), MK_LBUTTON) }, S_OK);
        assert_eq!(
            unsafe { source.QueryContinueDrag(BOOL(1), MODIFIERKEYS_FLAGS(0)) },
            DRAGDROP_S_CANCEL
        );
        assert_eq!(
            unsafe { source.QueryContinueDrag(BOOL(0), MODIFIERKEYS_FLAGS(0)) },
            DRAGDROP_S_DROP
        );
    }
}
