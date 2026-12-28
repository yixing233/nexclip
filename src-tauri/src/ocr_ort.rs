use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use image::imageops::FilterType;
use image::{GenericImageView, RgbImage};
use ndarray::Array4;
use ort::ep::DirectML;
use ort::session::Session;
use ort::value::Tensor;

use crate::clipboard_tools::{OcrLine, OcrResult};

const DET_PAD: u32 = 16;
const DET_THRESH: f32 = 0.3;
const DET_BOX_THRESH: f32 = 0.5;
const DET_UNCLIP_RATIO: f32 = 1.5;
const REC_HEIGHT: u32 = 48;
const REC_MAX_WIDTH: u32 = 2048;
const REC_BATCH_SIZE: usize = 8;
const REC_MIN_SCORE: f32 = 0.35;

struct CachedOcrModel {
    cache_key: String,
    det_session: Session,
    rec_session: Session,
    dict: Vec<String>,
    det_backend: &'static str,
    rec_backend: &'static str,
}

static ORT_INIT: OnceLock<Result<(), String>> = OnceLock::new();
static MODEL_CACHE: OnceLock<Mutex<Option<CachedOcrModel>>> = OnceLock::new();

fn model_cache() -> &'static Mutex<Option<CachedOcrModel>> {
    MODEL_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn invalidate_cache() {
    if let Ok(mut guard) = model_cache().lock() {
        *guard = None;
    }
}

pub(crate) fn ensure_ort_initialized(dll_path: &Path) -> Result<(), String> {
    ORT_INIT
        .get_or_init(|| {
            if !dll_path.is_file() {
                return Err(format!("ONNX Runtime 动态库不存在: {}", dll_path.display()));
            }
            ort::init_from(dll_path)
                .map_err(|err| format!("加载 ONNX Runtime 失败: {err}"))?
                .with_name("nexclip-ocr")
                .commit();
            Ok(())
        })
        .clone()
}

pub(crate) fn build_cpu_session(model_path: &Path) -> Result<Session, String> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4);
    let cpu_attempt: ort::Result<Session> = (|| {
        let mut builder = Session::builder()?.with_intra_threads(threads)?;
        builder.commit_from_file(model_path)
    })();
    cpu_attempt.map_err(|cpu_err| format!("加载 CPU OCR 模型失败: {cpu_err}"))
}

fn build_session(model_path: &Path) -> Result<(Session, &'static str), String> {
    let dml_attempt: ort::Result<Session> = (|| {
        let mut builder = Session::builder()?
            .with_memory_pattern(false)?
            .with_parallel_execution(false)?
            .with_execution_providers([DirectML::default().build()])?;
        builder.commit_from_file(model_path)
    })();

    match dml_attempt {
        Ok(session) => Ok((session, "directml")),
        Err(dml_err) => {
            log::warn!(
                "DirectML session init failed for {}, falling back to CPU: {}",
                model_path.display(),
                dml_err
            );
            let cpu_session = build_cpu_session(model_path)
                .map_err(|cpu_err| format!("加载 OCR 模型失败（DirectML: {dml_err}; {cpu_err}）"))?;
            Ok((cpu_session, "cpu"))
        }
    }
}

fn load_dictionary(dict_path: &Path) -> Result<Vec<String>, String> {
    let raw = fs::read_to_string(dict_path)
        .map_err(|err| format!("读取 OCR 字典失败: {err}"))?;
    let mut chars: Vec<String> = raw
        .lines()
        .map(|line| line.trim_end_matches('\r').to_string())
        .collect();
    if chars.is_empty() {
        return Err("OCR 字典为空".to_string());
    }
    // Append trailing space entry if not already present (PaddleOCR use_space_char=true).
    if chars.last().map(String::as_str) != Some(" ") {
        chars.push(" ".to_string());
    }
    Ok(chars)
}

pub struct OrtOcrPaths {
    pub cache_key: String,
    pub ort_dll: PathBuf,
    pub det_model: PathBuf,
    pub rec_model: PathBuf,
    pub dict_file: PathBuf,
    pub max_side_len: u32,
}

pub fn recognize_image(paths: &OrtOcrPaths, image_path: &Path) -> Result<OcrResult, String> {
    ensure_ort_initialized(&paths.ort_dll)?;
    let img = image::open(image_path)
        .map_err(|err| format!("读取 OCR 图片失败: {err}"))?
        .to_rgb8();
    recognize_rgb(paths, &img)
}

pub fn recognize_rgb(paths: &OrtOcrPaths, img: &RgbImage) -> Result<OcrResult, String> {
    ensure_ort_initialized(&paths.ort_dll)?;
    let (orig_w, orig_h) = img.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Ok(OcrResult {
            text: String::new(),
            lines: Vec::new(),
            image_path: None,
        });
    }

    let mut cache = model_cache()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let needs_load = cache
        .as_ref()
        .map(|entry| entry.cache_key != paths.cache_key)
        .unwrap_or(true);
    if needs_load {
        *cache = None;
        let (det_session, det_backend) = build_session(&paths.det_model)?;
        let (rec_session, rec_backend) = build_session(&paths.rec_model)?;
        let dict = load_dictionary(&paths.dict_file)?;
        log::info!(
            "Loaded native ORT OCR model '{}' (det={}, rec={}, dict={})",
            paths.cache_key,
            det_backend,
            rec_backend,
            dict.len()
        );
        *cache = Some(CachedOcrModel {
            cache_key: paths.cache_key.clone(),
            det_session,
            rec_session,
            dict,
            det_backend,
            rec_backend,
        });
    }
    let model = cache.as_mut().expect("cached model initialized");

    let padded = pad_image_edge(img, DET_PAD);
    let boxes = match detect_text_boxes(&mut model.det_session, &padded, paths.max_side_len) {
        Ok(boxes) => boxes,
        Err(err) if model.det_backend == "directml" => {
            log::warn!("DirectML det inference failed, falling back to CPU: {err}");
            model.det_session = build_cpu_session(&paths.det_model)?;
            model.det_backend = "cpu";
            detect_text_boxes(&mut model.det_session, &padded, paths.max_side_len)?
        }
        Err(err) => return Err(err),
    };
    if boxes.is_empty() {
        return Ok(OcrResult {
            text: String::new(),
            lines: Vec::new(),
            image_path: None,
        });
    }

    let mut sorted_boxes = sort_boxes_reading_order(boxes);
    let recognized = match recognize_crops(&mut model.rec_session, &model.dict, &padded, &sorted_boxes) {
        Ok(res) => res,
        Err(err) if model.rec_backend == "directml" => {
            log::warn!("DirectML rec inference failed, falling back to CPU: {err}");
            model.rec_session = build_cpu_session(&paths.rec_model)?;
            model.rec_backend = "cpu";
            recognize_crops(&mut model.rec_session, &model.dict, &padded, &sorted_boxes)?
        }
        Err(err) => return Err(err),
    };

    let mut lines = Vec::with_capacity(recognized.len());
    let mut assembled_text = String::new();
    let mut prev_line: Option<(f64, f64)> = None;
    for (rect, (text, score)) in sorted_boxes.drain(..).zip(recognized.into_iter()) {
        let cleaned = text.trim();
        if cleaned.is_empty() || score < REC_MIN_SCORE {
            continue;
        }
        let x0 = ((rect.x0 - DET_PAD as f32) / orig_w as f32).clamp(0.0, 1.0);
        let y0 = ((rect.y0 - DET_PAD as f32) / orig_h as f32).clamp(0.0, 1.0);
        let x1 = ((rect.x1 - DET_PAD as f32) / orig_w as f32).clamp(0.0, 1.0);
        let y1 = ((rect.y1 - DET_PAD as f32) / orig_h as f32).clamp(0.0, 1.0);
        let width = (x1 - x0).max(0.0);
        let height = (y1 - y0).max(0.0);
        if width <= 0.0 || height <= 0.0 {
            continue;
        }
        let cur_y0 = y0 as f64;
        let cur_y1 = y1 as f64;
        if let Some((py0, py1)) = prev_line {
            let overlap = (cur_y1.min(py1) - cur_y0.max(py0)).max(0.0);
            let min_h = (cur_y1 - cur_y0).min(py1 - py0).max(1e-6);
            if overlap / min_h > 0.5 {
                assembled_text.push(' ');
            } else {
                assembled_text.push('\n');
            }
        }
        assembled_text.push_str(cleaned);
        prev_line = Some((cur_y0, cur_y1));
        lines.push(OcrLine {
            text: cleaned.to_string(),
            x: x0 as f64,
            y: y0 as f64,
            width: width as f64,
            height: height as f64,
        });
    }

    Ok(OcrResult {
        text: assembled_text,
        lines,
        image_path: None,
    })
}

#[derive(Clone, Copy, Debug)]
struct TextBox {
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
}

fn pad_image_edge(img: &RgbImage, pad: u32) -> RgbImage {
    let (w, h) = img.dimensions();
    let new_w = w + pad * 2;
    let new_h = h + pad * 2;
    let mut out = RgbImage::new(new_w, new_h);
    for ny in 0..new_h {
        let sy = ny.saturating_sub(pad).min(h - 1);
        for nx in 0..new_w {
            let sx = nx.saturating_sub(pad).min(w - 1);
            out.put_pixel(nx, ny, *img.get_pixel(sx, sy));
        }
    }
    out
}

fn detect_text_boxes(
    session: &mut Session,
    img: &RgbImage,
    max_side_len: u32,
) -> Result<Vec<TextBox>, String> {
    let (w, h) = img.dimensions();
    let max_dim = w.max(h) as f32;
    let mut ratio = 1.0f32;
    if max_dim > max_side_len as f32 {
        ratio = max_side_len as f32 / max_dim;
    } else if max_dim < 320.0 {
        ratio = (640.0 / max_dim).min(2.0);
    }

    let resize_w = (((w as f32 * ratio) / 32.0).round() as u32).max(1) * 32;
    let resize_h = (((h as f32 * ratio) / 32.0).round() as u32).max(1) * 32;
    let resized = if resize_w == w && resize_h == h {
        img.clone()
    } else {
        image::imageops::resize(img, resize_w, resize_h, FilterType::Triangle)
    };

    let rw = resize_w as usize;
    let rh = resize_h as usize;
    let plane = rw * rh;
    let mut data = vec![0.0f32; 3 * plane];
    let raw = resized.as_raw();
    let mean = [0.485f32, 0.456, 0.406];
    let std = [0.229f32, 0.224, 0.225];
    let inv_std = [1.0 / (255.0 * std[0]), 1.0 / (255.0 * std[1]), 1.0 / (255.0 * std[2])];
    let offset = [mean[0] / std[0], mean[1] / std[1], mean[2] / std[2]];
    let (c0, rest) = data.split_at_mut(plane);
    let (c1, c2) = rest.split_at_mut(plane);
    for (i, px) in raw.chunks_exact(3).enumerate() {
        c0[i] = px[2] as f32 * inv_std[0] - offset[0];
        c1[i] = px[1] as f32 * inv_std[1] - offset[1];
        c2[i] = px[0] as f32 * inv_std[2] - offset[2];
    }
    let input = Array4::from_shape_vec((1, 3, rh, rw), data)
        .map_err(|err| format!("构建检测输入形状失败: {err}"))?;

    let tensor = Tensor::from_array(input)
        .map_err(|err| format!("构建检测输入张量失败: {err}"))?;
    let outputs = session
        .run(ort::inputs![tensor])
        .map_err(|err| format!("OCR 文本检测推理失败: {err}"))?;
    let prob_view = outputs[0]
        .try_extract_array::<f32>()
        .map_err(|err| format!("解析检测输出张量失败: {err}"))?;

    let shape = prob_view.shape();
    if shape.len() != 4 {
        return Err(format!("检测输出维度异常: {:?}", shape));
    }
    let out_h = shape[2];
    let out_w = shape[3];
    let probs: Vec<f32> = prob_view.iter().copied().collect();
    let scale_x = w as f32 / out_w as f32;
    let scale_y = h as f32 / out_h as f32;

    Ok(extract_boxes_from_prob_map(
        &probs,
        out_w,
        out_h,
        scale_x,
        scale_y,
        w as f32,
        h as f32,
    ))
}

fn extract_boxes_from_prob_map(
    probs: &[f32],
    map_w: usize,
    map_h: usize,
    scale_x: f32,
    scale_y: f32,
    img_w: f32,
    img_h: f32,
) -> Vec<TextBox> {
    let total = map_w * map_h;
    let mut visited = vec![false; total];
    let mut queue = VecDeque::new();
    let mut boxes = Vec::new();

    for sy in 0..map_h {
        for sx in 0..map_w {
            let start = sy * map_w + sx;
            if visited[start] || probs[start] <= DET_THRESH {
                continue;
            }
            visited[start] = true;
            queue.push_back((sx, sy));

            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;
            let mut area = 0usize;
            let mut prob_sum = 0.0f32;

            while let Some((cx, cy)) = queue.pop_front() {
                area += 1;
                prob_sum += probs[cy * map_w + cx];
                if cx < min_x {
                    min_x = cx;
                }
                if cx > max_x {
                    max_x = cx;
                }
                if cy < min_y {
                    min_y = cy;
                }
                if cy > max_y {
                    max_y = cy;
                }

                let neighbors = [
                    (cx.wrapping_sub(1), cy),
                    (cx + 1, cy),
                    (cx, cy.wrapping_sub(1)),
                    (cx, cy + 1),
                ];
                for (nx, ny) in neighbors {
                    if nx < map_w && ny < map_h {
                        let idx = ny * map_w + nx;
                        if !visited[idx] && probs[idx] > DET_THRESH {
                            visited[idx] = true;
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }

            let bw = (max_x - min_x + 1) as f32;
            let bh = (max_y - min_y + 1) as f32;
            if area < 10 || bw < 3.0 || bh < 2.0 {
                continue;
            }
            let mean_score = prob_sum / area as f32;
            if mean_score < DET_BOX_THRESH {
                continue;
            }

            // DBNet unclip expansion for axis-aligned text boxes.
            let rect_area = bw * bh;
            let perimeter = 2.0 * (bw + bh);
            let distance = (rect_area * DET_UNCLIP_RATIO) / perimeter.max(1.0);
            let pad_x = distance * 1.15;
            let pad_y = (distance * 0.95).min(bh * 0.65);

            let x0 = ((min_x as f32 - pad_x) * scale_x).clamp(0.0, img_w);
            let y0 = ((min_y as f32 - pad_y) * scale_y).clamp(0.0, img_h);
            let x1 = ((max_x as f32 + 1.0 + pad_x) * scale_x).clamp(0.0, img_w);
            let y1 = ((max_y as f32 + 1.0 + pad_y) * scale_y).clamp(0.0, img_h);
            if x1 - x0 >= 4.0 && y1 - y0 >= 4.0 {
                boxes.push(TextBox { x0, y0, x1, y1 });
            }
        }
    }

    boxes
}

fn sort_boxes_reading_order(mut boxes: Vec<TextBox>) -> Vec<TextBox> {
    boxes.sort_by(|a, b| {
        let ay = (a.y0 + a.y1) * 0.5;
        let by = (b.y0 + b.y1) * 0.5;
        ay.total_cmp(&by).then_with(|| a.x0.total_cmp(&b.x0))
    });

    let mut rows: Vec<Vec<TextBox>> = Vec::new();
    for rect in boxes {
        if let Some(last_row) = rows.last_mut() {
            let ref_box = last_row[0];
            let overlap = (rect.y1.min(ref_box.y1) - rect.y0.max(ref_box.y0)).max(0.0);
            let min_h = (rect.y1 - rect.y0).min(ref_box.y1 - ref_box.y0).max(1.0);
            if overlap / min_h > 0.45 {
                last_row.push(rect);
                continue;
            }
        }
        rows.push(vec![rect]);
    }

    let mut ordered = Vec::new();
    for mut row in rows {
        row.sort_by(|a, b| a.x0.total_cmp(&b.x0));
        ordered.extend(row);
    }
    ordered
}

fn recognize_crops(
    session: &mut Session,
    dict: &[String],
    img: &RgbImage,
    boxes: &[TextBox],
) -> Result<Vec<(String, f32)>, String> {
    let (img_w, img_h) = img.dimensions();
    let mut prepared: Vec<(usize, RgbImage)> = Vec::with_capacity(boxes.len());
    for (idx, rect) in boxes.iter().enumerate() {
        let x = (rect.x0.floor() as u32).min(img_w.saturating_sub(1));
        let y = (rect.y0.floor() as u32).min(img_h.saturating_sub(1));
        let cw = ((rect.x1.ceil() as u32).saturating_sub(x))
            .max(1)
            .min(img_w - x);
        let ch = ((rect.y1.ceil() as u32).saturating_sub(y))
            .max(1)
            .min(img_h - y);
        let crop = img.view(x, y, cw, ch).to_image();
        let target_w = (((cw as f32 * REC_HEIGHT as f32) / ch as f32).ceil() as u32)
            .clamp(REC_HEIGHT, REC_MAX_WIDTH);
        let resized = image::imageops::resize(&crop, target_w, REC_HEIGHT, FilterType::Triangle);
        prepared.push((idx, resized));
    }

    // Group by similar widths to minimize right-padding inside each batch.
    prepared.sort_by_key(|(_, crop)| crop.width());
    let mut results = vec![(String::new(), 0.0f32); boxes.len()];

    for chunk in prepared.chunks(REC_BATCH_SIZE) {
        let batch_n = chunk.len();
        let max_w = chunk
            .iter()
            .map(|(_, c)| c.width() as usize)
            .max()
            .unwrap_or(REC_HEIGHT as usize);
        let rec_h = REC_HEIGHT as usize;
        let plane = rec_h * max_w;
        let sample_stride = 3 * plane;
        let mut data = vec![0.0f32; batch_n * sample_stride];
        for (b_idx, (_, crop)) in chunk.iter().enumerate() {
            let cw = crop.width() as usize;
            let raw = crop.as_raw();
            let base = b_idx * sample_stride;
            for y in 0..rec_h {
                let row_dst = y * max_w;
                let row_src = y * cw * 3;
                for x in 0..cw {
                    let s = row_src + x * 3;
                    let d = row_dst + x;
                    data[base + d] = raw[s + 2] as f32 * (1.0 / 127.5) - 1.0;
                    data[base + plane + d] = raw[s + 1] as f32 * (1.0 / 127.5) - 1.0;
                    data[base + 2 * plane + d] = raw[s] as f32 * (1.0 / 127.5) - 1.0;
                }
            }
        }
        let input = Array4::from_shape_vec((batch_n, 3, rec_h, max_w), data)
            .map_err(|err| format!("构建识别输入形状失败: {err}"))?;

        let tensor = Tensor::from_array(input)
            .map_err(|err| format!("构建识别输入张量失败: {err}"))?;
        let outputs = session
            .run(ort::inputs![tensor])
            .map_err(|err| format!("OCR 文本识别推理失败: {err}"))?;
        let logits = outputs[0]
            .try_extract_array::<f32>()
            .map_err(|err| format!("解析识别输出张量失败: {err}"))?;

        let shape = logits.shape();
        if shape.len() != 3 {
            return Err(format!("识别输出维度异常: {:?}", shape));
        }
        let steps = shape[1];
        let classes = shape[2];
        let contiguous = logits.as_standard_layout();
        let slice = contiguous
            .as_slice()
            .ok_or_else(|| "识别输出张量非连续内存".to_string())?;

        for (b_idx, (orig_idx, _)) in chunk.iter().enumerate() {
            let mut text = String::new();
            let mut score_sum = 0.0f32;
            let mut char_count = 0usize;
            let mut prev_id = 0usize;
            let batch_base = b_idx * steps * classes;

            for t in 0..steps {
                let row = &slice[batch_base + t * classes..batch_base + (t + 1) * classes];
                let mut best_id = 0usize;
                let mut best_val = f32::NEG_INFINITY;
                for (c, &val) in row.iter().enumerate() {
                    if val > best_val {
                        best_val = val;
                        best_id = c;
                    }
                }
                if best_id != 0 && best_id != prev_id {
                    let dict_idx = best_id - 1;
                    if let Some(ch) = dict.get(dict_idx) {
                        text.push_str(ch);
                    } else {
                        text.push(' ');
                    }
                    score_sum += best_val;
                    char_count += 1;
                }
                prev_id = best_id;
            }
            let avg_score = if char_count > 0 {
                score_sum / char_count as f32
            } else {
                0.0
            };
            results[*orig_idx] = (text, avg_score);
        }
    }

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    #[ignore]
    fn bench_directml_ocr_from_env() {
        let dll = PathBuf::from(std::env::var("ORT_BENCH_DLL").expect("ORT_BENCH_DLL"));
        let det = PathBuf::from(std::env::var("ORT_BENCH_DET").expect("ORT_BENCH_DET"));
        let rec = PathBuf::from(std::env::var("ORT_BENCH_REC").expect("ORT_BENCH_REC"));
        let dict = PathBuf::from(std::env::var("ORT_BENCH_DICT").expect("ORT_BENCH_DICT"));
        let img = PathBuf::from(std::env::var("ORT_BENCH_IMG").expect("ORT_BENCH_IMG"));
        let max_side: u32 = std::env::var("ORT_BENCH_MAX_SIDE")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(1536);
        let paths = OrtOcrPaths {
            cache_key: format!("bench:{}", det.display()),
            ort_dll: dll,
            det_model: det,
            rec_model: rec,
            dict_file: dict,
            max_side_len: max_side,
        };
        let t0 = Instant::now();
        let r1 = recognize_image(&paths, &img).expect("cold ocr");
        let cold_ms = t0.elapsed().as_millis();
        let t1 = Instant::now();
        let r2 = recognize_image(&paths, &img).expect("warm ocr");
        let warm_ms = t1.elapsed().as_millis();
        let backends = {
            let guard = model_cache().lock().unwrap();
            guard.as_ref().map(|m| (m.det_backend, m.rec_backend)).unwrap_or(("none", "none"))
        };
        println!("BACKENDS={:?} COLD={}ms WARM={}ms LINES={}", backends, cold_ms, warm_ms, r2.lines.len());
        println!("--- TEXT ---\n{}", r1.text);
        assert!(!r2.text.trim().is_empty());
    }
}
