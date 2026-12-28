use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

use image::{imageops, GenericImageView, RgbaImage};
use ndarray::Array4;
use ort::session::Session;
use ort::value::Tensor;
use serde::Deserialize;

use crate::ocr_ort;

#[derive(Deserialize)]
struct FormulaConfig {
    input_size: [u32; 2],
    bos_token_id: i64,
    eos_token_id: i64,
    max_new_tokens: usize,
    num_decoder_layers: usize,
    num_heads: usize,
    head_dim: usize,
    parallel_tokens: usize,
}

#[derive(Deserialize)]
struct Tokenizer {
    model: Vocabulary,
    added_tokens: Vec<AddedToken>,
}

#[derive(Deserialize)]
struct Vocabulary {
    vocab: HashMap<String, i64>,
}

#[derive(Deserialize)]
struct AddedToken {
    id: i64,
    special: bool,
}

fn load_tokens(path: &Path) -> Result<HashMap<i64, Vec<u8>>, String> {
    let data = fs::read(path).map_err(|err| format!("读取公式分词器失败: {err}"))?;
    let tokenizer: Tokenizer =
        serde_json::from_slice(&data).map_err(|err| format!("解析公式分词器失败: {err}"))?;
    let mut table = HashMap::with_capacity(256);
    let mut next = 256;
    for byte in 0u8..=255 {
        let character = match byte {
            33..=126 | 161..=172 | 174..=255 => char::from(byte),
            _ => {
                next += 1;
                char::from_u32(next - 1).unwrap()
            }
        };
        table.insert(character, byte);
    }
    let mut tokens = HashMap::with_capacity(tokenizer.model.vocab.len());
    for (piece, id) in tokenizer.model.vocab {
        let bytes = piece
            .chars()
            .map(|ch| table.get(&ch).copied())
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| format!("公式词元编码异常: {id}"))?;
        tokens.insert(id, bytes);
    }
    for token in tokenizer.added_tokens {
        if token.special {
            tokens.insert(token.id, Vec::new());
        }
    }
    Ok(tokens)
}

struct FormulaModel {
    encoder: Session,
    decoder: Session,
    tokens: HashMap<i64, Vec<u8>>,
    config: FormulaConfig,
}

static MODEL: Mutex<Option<FormulaModel>> = Mutex::new(None);

pub fn invalidate_cache() {
    *MODEL.lock().unwrap_or_else(|err| err.into_inner()) = None;
}

pub fn recognize(dir: &Path, image: &RgbaImage) -> Result<String, String> {
    let mut cache = MODEL.lock().unwrap_or_else(|err| err.into_inner());
    if cache.is_none() {
        let data = fs::read(dir.join("config.json"))
            .map_err(|err| format!("读取公式模型配置失败: {err}"))?;
        let config: FormulaConfig =
            serde_json::from_slice(&data).map_err(|err| format!("解析公式模型配置失败: {err}"))?;
        if config.input_size != [384, 384] || config.parallel_tokens != 3 {
            return Err("公式模型配置与 PP-FormulaNet_plus-S 不匹配".into());
        }
        *cache = Some(FormulaModel {
            config,
            tokens: load_tokens(&dir.join("tokenizer.json"))?,
            encoder: ocr_ort::build_cpu_session(&dir.join("encoder.onnx"))?,
            decoder: ocr_ort::build_cpu_session(&dir.join("decoder.onnx"))?,
        });
    }
    let model = cache.as_mut().expect("initialized formula model");
    let pixel = preprocess(image, model.config.input_size)?;
    let input = Tensor::from_array(pixel).map_err(|err| err.to_string())?;
    let encoded = model
        .encoder
        .run(ort::inputs!["image" => input])
        .map_err(|err| format!("公式编码器推理失败: {err}"))?;
    if encoded.len() != 2 {
        return Err("公式编码器输出异常".into());
    }
    let config = &model.config;
    let shape = [
        config.num_decoder_layers,
        1,
        config.num_heads,
        0,
        config.head_dim,
    ];
    let empty_cache = || {
        Tensor::from_array(ndarray::Array5::<f32>::zeros(shape))
            .map(|tensor| tensor.into_dyn())
            .map_err(|err| err.to_string())
    };
    let mut past_keys = empty_cache()?;
    let mut past_values = empty_cache()?;
    let mut ids = vec![config.bos_token_id; config.parallel_tokens];
    let mut text = Vec::new();
    for _ in 0..config.max_new_tokens.min(341) {
        let input_ids = Tensor::from_array(([1, ids.len()], ids)).map_err(|err| err.to_string())?;
        let output = model
            .decoder
            .run(ort::inputs![
                "input_ids" => input_ids,
                "past_self_k" => past_keys,
                "past_self_v" => past_values,
                "cross_k" => &encoded[0],
                "cross_v" => &encoded[1],
            ])
            .map_err(|err| format!("公式解码器推理失败: {err}"))?;
        let mut tensors = output.into_iter().map(|(_, value)| value);
        let mut next_tensor = || {
            tensors
                .next()
                .ok_or_else(|| "公式解码器输出不完整".to_string())
        };
        let scores = next_tensor()?;
        past_keys = next_tensor()?;
        past_values = next_tensor()?;
        let (dims, logits) = scores
            .try_extract_tensor::<f32>()
            .map_err(|err| err.to_string())?;
        if dims.len() != 3
            || dims[0] != 1
            || dims[1] < config.parallel_tokens as i64
            || dims[2] <= 0
        {
            return Err(format!("公式解码器输出维度异常: {dims:?}"));
        }
        let vocab_size = dims[2] as usize;
        let start = logits.len() - config.parallel_tokens * vocab_size;
        ids = Vec::with_capacity(config.parallel_tokens);
        for row in logits[start..].chunks_exact(vocab_size) {
            let mut best = 0;
            for (index, score) in row.iter().enumerate().skip(1) {
                if *score > row[best] {
                    best = index;
                }
            }
            let id = best as i64;
            if id == config.eos_token_id {
                let raw = String::from_utf8(text).map_err(|_| "公式字符解码失败".to_string())?;
                return Ok(normalize_latex_spacing(&raw));
            }
            let bytes = model
                .tokens
                .get(&id)
                .ok_or_else(|| format!("未知公式词元: {id}"))?;
            text.extend_from_slice(bytes);
            ids.push(id);
        }
    }
    Err("公式过长，请分段框选后重试".into())
}

fn preprocess(image: &RgbaImage, [height, width]: [u32; 2]) -> Result<Array4<f32>, String> {
    let mut gray = imageops::grayscale(image);
    let (mut left, mut top) = gray.dimensions();
    let (mut right, mut bottom) = (0, 0);
    let (mut low, mut high, mut total) = (255u8, 0u8, 0u64);
    for &value in gray.as_raw() {
        low = low.min(value);
        high = high.max(value);
        total += u64::from(value);
    }
    if high.saturating_sub(low) < 3 {
        return Err("选区内没有清晰的公式，请重新框选".into());
    }
    if 2 * total < (u64::from(low) + u64::from(high)) * gray.as_raw().len() as u64 {
        imageops::invert(&mut gray);
        (low, high) = (255 - high, 255 - low);
    }
    let threshold = low + (u16::from(high - low) * 200 / 255) as u8;
    for (column, row, pixel) in gray.enumerate_pixels() {
        if pixel[0] < threshold {
            left = left.min(column);
            top = top.min(row);
            right = right.max(column);
            bottom = bottom.max(row);
        }
    }
    let cropped = gray.view(left, top, right - left + 1, bottom - top + 1);
    let scale =
        (width as f32 / cropped.width() as f32).min(height as f32 / cropped.height() as f32);
    let fit_width = ((cropped.width() as f32 * scale).round() as u32).clamp(1, width);
    let fit_height = ((cropped.height() as f32 * scale).round() as u32).clamp(1, height);
    let fitted = imageops::resize(
        &*cropped,
        fit_width,
        fit_height,
        imageops::FilterType::Triangle,
    );
    let offset_x = (width - fit_width) / 2;
    let offset_y = (height - fit_height) / 2;
    let normalize = |value: u8| (f32::from(value) / 255.0 - 0.7931) / 0.1738;
    let mut tensor = Array4::from_elem((1, 1, height as usize, width as usize), normalize(0));
    for (column, row, pixel) in fitted.enumerate_pixels() {
        tensor[[
            0,
            0,
            (row + offset_y) as usize,
            (column + offset_x) as usize,
        ]] = normalize(pixel[0]);
    }
    Ok(tensor)
}

fn normalize_latex_spacing(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut pending_space = false;
    let mut previous = ' ';
    for ch in input.trim().chars() {
        if ch.is_ascii_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space
            && (previous == '\\' || (previous.is_ascii_alphabetic() && ch.is_ascii_alphabetic()))
        {
            result.push(' ');
        }
        pending_space = false;
        result.push(ch);
        previous = ch;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_preserves_command_boundaries() {
        assert_eq!(
            normalize_latex_spacing(r"  \frac { \sin x } { 2 } "),
            r"\frac{\sin x}{2}"
        );
    }

    #[test]
    fn blank_and_thin_selections_are_bounded() {
        let mut image = RgbaImage::from_pixel(4096, 4, image::Rgba([255; 4]));
        assert!(preprocess(&image, [384, 384]).is_err());
        for column in 0..image.width() {
            image.put_pixel(column, 2, image::Rgba([0, 0, 0, 255]));
        }
        let light = preprocess(&image, [384, 384]).unwrap();
        assert_eq!(light.dim(), (1, 1, 384, 384));
        imageops::invert(&mut image);
        assert_eq!(light, preprocess(&image, [384, 384]).unwrap());
    }
}
