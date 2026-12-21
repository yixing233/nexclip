//! 智能识别引擎:色值 / 本地路径 / 网盘深链 / 通用网址。
//!
//! 移植自 C# SmartActionService + SmartAction(44+584 行)。
//! 动作表示为数据(而非闭包):`SmartAction.action` 描述主/次操作,
//! 由 toast 前端展示、`smart_exec` 命令执行。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SmartKind {
    Url,
    NetDisk,
    Color,
    LocalFolder,
    LocalFile,
}

/// 动作描述(前端按钮 → smart_exec 执行)。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartActionSpec {
    /// open_url | open_netdisk | open_path | locate_path | open_terminal | open_file | copy_text
    pub kind: String,
    pub arg: String,
}

/// 智能动作结果(toast 卡片 / 列表色块渲染)。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartAction {
    pub kind: SmartKind,
    pub title: String,
    pub subtitle: String,
    pub primary: SmartActionSpec,
    pub secondary: Option<SmartActionSpec>,
    /// 颜色专属:预览色(#RRGGBB[AA])与三种格式串
    pub preview_color: Option<String>,
    pub hex_color: Option<String>,
    pub rgb_color: Option<String>,
    pub hsl_color: Option<String>,
    /// 网盘专属:提取码
    pub extraction_code: Option<String>,
    /// 本地路径专属
    pub target_path: Option<String>,
}

/// 各开关(设置页智能识别区;forToast 时生效)。
#[derive(Debug, Clone, Copy, Default)]
pub struct SmartToggles {
    pub color: bool,
    pub path: bool,
    pub deep_link: bool,
    pub netdisk: bool,
    pub url: bool,
}

/// 设置页展示的网盘客户端状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetdiskProviderStatus {
    pub id: String,
    pub name: String,
    pub installed: bool,
}

const HEX_COLOR_RE: &str = r"^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$";
const RGB_COLOR_RE: &str = r"^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$";
const HSL_COLOR_RE: &str = r"^hsla?\(\s*(\d{1,3})\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%(?:\s*,\s*([\d.]+))?\s*\)$";
const EXTRACT_CODE_RE: &str =
    r"(?:提取码|密码|访问码|code|pwd)[:：\s]*([a-zA-Z0-9]{4,8})|[?&]pwd=([a-zA-Z0-9]{4,8})";
const URL_RE: &str = r"(?i)((?:https?://)?(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::[0-9]+)?(?:/[a-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]*)?)";

fn re(pattern: &str) -> regex::Regex {
    regex::Regex::new(pattern).expect("内置正则编译失败")
}

/// 检测入口。forToast=true 时按开关过滤(列表卡片色块始终要完整元数据)。
pub fn detect(raw_text: &str, toggles: SmartToggles, for_toast: bool) -> Option<SmartAction> {
    detect_with_lookup(raw_text, toggles, for_toast, |provider| {
        cached_netdisk_install(provider, false)
    })
}

fn detect_with_lookup<F>(
    raw_text: &str,
    toggles: SmartToggles,
    for_toast: bool,
    mut lookup: F,
) -> Option<SmartAction>
where
    F: FnMut(&'static NetdiskProvider) -> Option<NetdiskInstall>,
{
    let text = raw_text.trim();
    if text.is_empty() {
        return None;
    }
    if text.chars().take(2001).count() > 2000 {
        return if !for_toast || toggles.url { detect_general_url(text) } else { None };
    }

    // 1. 颜色
    if let Some(a) = detect_color(text) {
        return if !for_toast || toggles.color { Some(a) } else { None };
    }
    // 2. 本地路径
    if let Some(a) = detect_local_path(text) {
        return if !for_toast || toggles.path { Some(a) } else { None };
    }
    // 3. 网盘链接只在对应客户端可用时生成卡片。
    // 已识别的网盘链接没有客户端时不再回落成普通网页卡片。
    if extract_netdisk_link(text).is_some() {
        return detect_netdisk_with(text, &mut lookup)
            .filter(|_| !for_toast || toggles.netdisk);
    }
    // 4. 通用网址
    if let Some(a) = detect_general_url(text) {
        return if !for_toast || toggles.url { Some(a) } else { None };
    }
    None
}

// ---- 颜色 ----

#[derive(Debug, Clone, Copy)]
struct Rgba {
    r: u8,
    g: u8,
    b: u8,
    a: u8,
}

fn detect_color(text: &str) -> Option<SmartAction> {
    // HEX
    let hex_re = re(HEX_COLOR_RE);
    if hex_re.is_match(text) {
        if let Some(c) = parse_hex_color(text) {
            return Some(color_action(c, "HEX"));
        }
    }
    // RGB / RGBA
    let rgb_re = re(RGB_COLOR_RE);
    if let Some(m) = rgb_re.captures(text) {
        let g1 = |i: usize| m.get(i).map(|x| x.as_str().to_string());
        let r: u8 = g1(1)?.parse().ok()?;
        let g: u8 = g1(2)?.parse().ok()?;
        let b: u8 = g1(3)?.parse().ok()?;
        let a: u8 = match g1(4) {
            Some(av) => ((av.parse::<f64>().ok()?.clamp(0.0, 1.0)) * 255.0).round() as u8,
            None => 255,
        };
        return Some(color_action(Rgba { r, g, b, a }, "HEX"));
    }
    // HSL / HSLA
    let hsl_re = re(HSL_COLOR_RE);
    if let Some(m) = hsl_re.captures(text) {
        let g1 = |i: usize| m.get(i).map(|x| x.as_str().to_string());
        let h = g1(1)?.parse::<f64>().ok()? % 360.0;
        let sat = (g1(2)?.parse::<f64>().ok()? / 100.0).clamp(0.0, 1.0);
        let light = (g1(3)?.parse::<f64>().ok()? / 100.0).clamp(0.0, 1.0);
        let a: u8 = match g1(4) {
            Some(av) => ((av.parse::<f64>().ok()?.clamp(0.0, 1.0)) * 255.0).round() as u8,
            None => 255,
        };
        return Some(color_action(hsl_to_rgb(h, sat, light, a), "HEX"));
    }
    None
}

fn parse_hex_color(hex: &str) -> Option<Rgba> {
    let clean = hex.trim_start_matches('#');
    let pair = |s: &str| u8::from_str_radix(s, 16).ok();
    match clean.len() {
        3 => Some(Rgba {
            r: pair(&format!("{}", &clean[0..1].repeat(2)))?,
            g: pair(&format!("{}", &clean[1..2].repeat(2)))?,
            b: pair(&format!("{}", &clean[2..3].repeat(2)))?,
            a: 255,
        }),
        4 => Some(Rgba {
            r: pair(&clean[0..1].repeat(2))?,
            g: pair(&clean[1..2].repeat(2))?,
            b: pair(&clean[2..3].repeat(2))?,
            a: pair(&clean[3..4].repeat(2))?,
        }),
        6 => Some(Rgba {
            r: pair(&clean[0..2])?,
            g: pair(&clean[2..4])?,
            b: pair(&clean[4..6])?,
            a: 255,
        }),
        8 => Some(Rgba {
            r: pair(&clean[0..2])?,
            g: pair(&clean[2..4])?,
            b: pair(&clean[4..6])?,
            a: pair(&clean[6..8])?,
        }),
        _ => None,
    }
}

fn to_hex(c: Rgba) -> String {
    if c.a == 255 {
        format!("#{:02X}{:02X}{:02X}", c.r, c.g, c.b)
    } else {
        format!("#{:02X}{:02X}{:02X}{:02X}", c.r, c.g, c.b, c.a)
    }
}

fn to_rgb(c: Rgba) -> String {
    if c.a == 255 {
        format!("rgb({}, {}, {})", c.r, c.g, c.b)
    } else {
        format!("rgba({}, {}, {}, {})", c.r, c.g, c.b, round2(c.a as f64 / 255.0))
    }
}

fn round2(v: f64) -> String {
    format!("{:.2}", v)
}

fn to_hsl(c: Rgba) -> String {
    let r = c.r as f64 / 255.0;
    let g = c.g as f64 / 255.0;
    let b = c.b as f64 / 255.0;
    let max = r.max(g.max(b));
    let min = r.min(g.min(b));
    let l = (max + min) / 2.0;
    let (h, s) = if (max - min).abs() < 0.00001 {
        (0.0, 0.0)
    } else {
        let d = max - min;
        let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
        let h = if (max - r).abs() < 0.00001 {
            (g - b) / d + if g < b { 6.0 } else { 0.0 }
        } else if (max - g).abs() < 0.00001 {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        } / 6.0;
        (h, s)
    };
    let h_deg = (h * 360.0).round() as i64;
    let s_pct = (s * 100.0).round() as i64;
    let l_pct = (l * 100.0).round() as i64;
    if c.a == 255 {
        format!("hsl({}, {}%, {}%)", h_deg, s_pct, l_pct)
    } else {
        format!("hsla({}, {}%, {}%, {})", h_deg, s_pct, l_pct, round2(c.a as f64 / 255.0))
    }
}

fn hsl_to_rgb(h: f64, s: f64, l: f64, a: u8) -> Rgba {
    fn hue_to_rgb(p: f64, q: f64, mut t: f64) -> f64 {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    }
    let (r, g, b) = if s.abs() < 0.00001 {
        (l, l, l)
    } else {
        let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
        let p = 2.0 * l - q;
        let hk = h / 360.0;
        (
            hue_to_rgb(p, q, hk + 1.0 / 3.0),
            hue_to_rgb(p, q, hk),
            hue_to_rgb(p, q, hk - 1.0 / 3.0),
        )
    };
    Rgba {
        r: (r * 255.0).round().clamp(0.0, 255.0) as u8,
        g: (g * 255.0).round().clamp(0.0, 255.0) as u8,
        b: (b * 255.0).round().clamp(0.0, 255.0) as u8,
        a,
    }
}

fn color_action(c: Rgba, primary_source: &str) -> SmartAction {
    let hex = to_hex(c);
    let rgb = to_rgb(c);
    let hsl = to_hsl(c);
    // 主按钮:与来源格式不同的首选转换(HEX 来源→复制 RGB;RGB/HSL 来源→复制 HEX),与旧版一致
    let primary = if primary_source == "HEX" {
        SmartActionSpec { kind: "copy_text".into(), arg: rgb.clone() }
    } else {
        SmartActionSpec { kind: "copy_text".into(), arg: hex.clone() }
    };
    SmartAction {
        kind: SmartKind::Color,
        title: format!("色值预览 · {hex}"),
        subtitle: format!("{rgb}  ·  {hsl}"),
        primary,
        secondary: Some(SmartActionSpec { kind: "copy_text".into(), arg: hsl.clone() }),
        preview_color: Some(hex.clone()),
        hex_color: Some(hex),
        rgb_color: Some(rgb),
        hsl_color: Some(hsl),
        extraction_code: None,
        target_path: None,
    }
}

// ---- 本地路径 ----

fn detect_local_path(text: &str) -> Option<SmartAction> {
    let mut raw = text.trim().trim_matches(['"', '\'']).to_string();
    if raw.to_lowercase().starts_with("file:///") {
        raw = urldecode(&raw[8..]).replace('/', "\\");
    }
    // 必须为绝对盘符路径或 UNC
    let is_drive = raw.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && raw.chars().nth(1) == Some(':')
        && raw.chars().nth(2).is_some_and(|c| c == '\\' || c == '/');
    if !is_drive && !raw.starts_with("\\\\") {
        return None;
    }
    let normalized = raw.replace('/', "\\");
    let meta = std::fs::metadata(&normalized).ok()?;

    if meta.is_dir() {
        let dir_name = std::path::Path::new(&normalized)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| normalized.clone());
        Some(SmartAction {
            kind: SmartKind::LocalFolder,
            title: format!("打开所在位置 · {dir_name}"),
            subtitle: normalized.clone(),
            primary: SmartActionSpec { kind: "open_path".into(), arg: normalized.clone() },
            secondary: Some(SmartActionSpec { kind: "open_terminal".into(), arg: normalized.clone() }),
            preview_color: None,
            hex_color: None,
            rgb_color: None,
            hsl_color: None,
            extraction_code: None,
            target_path: Some(normalized),
        })
    } else {
        let file_name = std::path::Path::new(&normalized)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| normalized.clone());
        let size = meta.len();
        let size_str = if size < 1024 {
            format!("{size} B")
        } else if size < 1024 * 1024 {
            format!("{:.1} KB", size as f64 / 1024.0)
        } else if size < 1024 * 1024 * 1024 {
            format!("{:.1} MB", size as f64 / (1024.0 * 1024.0))
        } else {
            format!("{:.2} GB", size as f64 / (1024.0 * 1024.0 * 1024.0))
        };
        Some(SmartAction {
            kind: SmartKind::LocalFile,
            title: format!("打开所在位置 · {file_name}"),
            subtitle: format!("{normalized} ({size_str})"),
            primary: SmartActionSpec { kind: "locate_path".into(), arg: normalized.clone() },
            secondary: Some(SmartActionSpec { kind: "open_file".into(), arg: normalized.clone() }),
            preview_color: None,
            hex_color: None,
            rgb_color: None,
            hsl_color: None,
            extraction_code: None,
            target_path: Some(normalized),
        })
    }
}

fn urldecode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---- 网盘深链 ----

#[derive(Debug, Clone)]
struct NetdiskInstall {
    executable: std::path::PathBuf,
    args_template: Vec<String>,
}

struct NetdiskProvider {
    id: &'static str,
    name: &'static str,
    hosts: &'static [&'static str],
    protocols: &'static [&'static str],
    executables: &'static [&'static str],
    install_dirs: &'static [&'static str],
}

// 客户端路径与 URL 协议来自 Windows 常见安装布局;最终均以注册表或可执行文件实际存在为准。
const NETDISK_PROVIDERS: &[NetdiskProvider] = &[
    NetdiskProvider {
        id: "baidu",
        name: "百度网盘",
        hosts: &["pan.baidu.com", "yun.baidu.com"],
        protocols: &["baiduyunguanjia"],
        executables: &["BaiduNetdisk.exe", "BaiduNetdiskUnite.exe", "BaiduYunGuanjia.exe"],
        install_dirs: &[
            r"%APPDATA%\baidu\BaiduNetdisk",
            r"%LOCALAPPDATA%\baidu\BaiduNetdisk",
            r"%LOCALAPPDATA%\BaiduNetdisk",
            r"%PROGRAMFILES%\baidu\BaiduNetdisk",
            r"%PROGRAMFILES(X86)%\baidu\BaiduNetdisk",
            r"%APPDATA%\baidu\BaiduYunGuanjia",
        ],
    },
    NetdiskProvider {
        id: "aliyun",
        name: "阿里云盘",
        hosts: &["aliyundrive.com", "alipan.com"],
        protocols: &["aliyundrive", "alipan"],
        executables: &["aDrive.exe", "AliyunDrive.exe"],
        install_dirs: &[
            r"%LOCALAPPDATA%\Programs\aDrive",
            r"%LOCALAPPDATA%\Programs\AliyunDrive",
            r"%LOCALAPPDATA%\aDrive",
            r"%LOCALAPPDATA%\AliyunDrive",
            r"%PROGRAMFILES%\AliyunDrive",
            r"%PROGRAMFILES(X86)%\AliyunDrive",
        ],
    },
    NetdiskProvider {
        id: "quark",
        name: "夸克网盘",
        hosts: &["pan.quark.cn"],
        protocols: &["qkclouddrive", "quarkclouddrive"],
        executables: &["QuarkCloudDrive.exe", "QuarkNetDisk.exe"],
        install_dirs: &[
            r"%PROGRAMFILES(X86)%\quark-cloud-drive",
            r"%PROGRAMFILES%\quark-cloud-drive",
            r"%LOCALAPPDATA%\Programs\QuarkCloudDrive",
            r"%LOCALAPPDATA%\Programs\quark-cloud-drive",
            r"%LOCALAPPDATA%\QuarkCloudDrive",
        ],
    },
    NetdiskProvider {
        id: "123pan",
        name: "123云盘",
        hosts: &["123pan.com", "123pan.cn", "123684.com", "123865.com", "123912.com"],
        protocols: &["123pan"],
        executables: &["123pan.exe", "123panClient.exe"],
        install_dirs: &[
            r"%LOCALAPPDATA%\Programs\123pan",
            r"%LOCALAPPDATA%\123pan",
            r"%PROGRAMFILES%\123pan",
            r"%PROGRAMFILES(X86)%\123pan",
        ],
    },
    NetdiskProvider {
        id: "lanzou",
        name: "蓝奏云",
        hosts: &[],
        protocols: &[],
        executables: &[],
        install_dirs: &[],
    },
    NetdiskProvider {
        id: "115",
        name: "115网盘",
        hosts: &["115.com", "115cdn.com"],
        protocols: &["115"],
        executables: &["115Chrome.exe", "115.exe", "115Life.exe", "115Pan.exe", "115pc.exe"],
        install_dirs: &[
            r"%LOCALAPPDATA%\115Chrome",
            r"%LOCALAPPDATA%\115Chrome\Application",
            r"%PROGRAMFILES%\115Chrome",
            r"%PROGRAMFILES(X86)%\115Chrome",
            r"%LOCALAPPDATA%\115",
            r"%PROGRAMFILES%\115",
        ],
    },
    NetdiskProvider {
        id: "tianyi",
        name: "天翼云盘",
        hosts: &["cloud.189.cn"],
        protocols: &["cloud189"],
        executables: &["eCloud.exe", "CloudClient.exe", "TianyiCloud.exe"],
        install_dirs: &[
            r"%LOCALAPPDATA%\Programs\eCloud",
            r"%LOCALAPPDATA%\eCloud",
            r"%LOCALAPPDATA%\TianyiCloud",
            r"%PROGRAMFILES%\eCloud",
            r"%PROGRAMFILES(X86)%\eCloud",
            r"%PROGRAMFILES%\天翼云盘",
        ],
    },
    NetdiskProvider {
        id: "xunlei",
        name: "迅雷云盘",
        hosts: &["pan.xunlei.com", "yunpan.xunlei.com"],
        protocols: &["thunder", "xunlei"],
        executables: &["Thunder.exe", "Xunlei.exe"],
        install_dirs: &[
            r"%PROGRAMFILES%\Thunder Network\Thunder",
            r"%PROGRAMFILES%\Thunder Network\Thunder\Program",
            r"%PROGRAMFILES(X86)%\Thunder Network\Thunder",
            r"%PROGRAMFILES(X86)%\Thunder Network\Thunder\Program",
            r"%LOCALAPPDATA%\Thunder Network\Thunder",
        ],
    },
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetdiskLaunchRequest {
    provider: String,
    url: String,
    code: Option<String>,
}

fn host_matches_domain(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn is_lanzou_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 || labels.last() != Some(&"com") {
        return false;
    }
    let registrable = labels[labels.len() - 2];
    registrable.starts_with("lanzou") && registrable.len() <= 9
}

fn provider_for_host(host: &str) -> Option<&'static NetdiskProvider> {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    NETDISK_PROVIDERS.iter().find(|provider| {
        if provider.id == "lanzou" {
            is_lanzou_host(&host)
        } else {
            provider
                .hosts
                .iter()
                .any(|domain| host_matches_domain(&host, domain))
        }
    })
}

fn provider_by_id(id: &str) -> Option<&'static NetdiskProvider> {
    NETDISK_PROVIDERS
        .iter()
        .find(|provider| provider.id.eq_ignore_ascii_case(id))
}

fn extract_netdisk_link(text: &str) -> Option<(reqwest::Url, &'static NetdiskProvider)> {
    let url_re = re(URL_RE);
    for matched in url_re.find_iter(text) {
        let candidate = matched
            .as_str()
            .trim_end_matches([',', '.', ';', ':', '!', ')', ']', '}', '"', '\'']);
        if let Some(url) = parse_web_link(candidate) {
            if matches!(url.scheme(), "http" | "https") {
                if let Some(host) = url.host_str() {
                    if let Some(provider) = provider_for_host(host) {
                        if url.path() != "/" || url.query().is_some() {
                            return Some((url, provider));
                        }
                    }
                }
            }
        }
    }
    None
}

fn is_code_query_key(key: &str) -> bool {
    ["pwd", "code"]
        .iter()
        .any(|candidate| key.eq_ignore_ascii_case(candidate))
}

fn normalize_extraction_code(raw: &str) -> Option<String> {
    let code = raw.trim();
    if (4..=8).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        Some(code.to_string())
    } else {
        None
    }
}

fn extract_netdisk_code(text: &str, url: &reqwest::Url) -> Option<String> {
    for (key, value) in url.query_pairs() {
        if is_code_query_key(&key) {
            if let Some(code) = normalize_extraction_code(&value) {
                return Some(code);
            }
        }
    }
    let code_re = re(EXTRACT_CODE_RE);
    code_re
        .captures(text)
        .and_then(|captures| captures.get(1).or_else(|| captures.get(2)))
        .and_then(|matched| normalize_extraction_code(matched.as_str()))
}

fn netdisk_launch_url(url: &reqwest::Url, code: Option<&str>) -> String {
    let mut target = url.clone();
    if let Some(code) = code.filter(|code| !code.is_empty()) {
        let already_present = target.query_pairs().any(|(key, _)| is_code_query_key(&key));
        if !already_present {
            target.query_pairs_mut().append_pair("pwd", code);
        }
    }
    target.to_string()
}

fn detect_netdisk_with<F>(text: &str, lookup: &mut F) -> Option<SmartAction>
where
    F: FnMut(&'static NetdiskProvider) -> Option<NetdiskInstall>,
{
    let (url, provider) = extract_netdisk_link(text)?;
    let extraction_code = extract_netdisk_code(text, &url);
    lookup(provider)?;

    let launch_url = netdisk_launch_url(&url, extraction_code.as_deref());
    let request = NetdiskLaunchRequest {
        provider: provider.id.to_string(),
        url: launch_url,
        code: extraction_code.clone(),
    };
    let title = match &extraction_code {
        Some(code) => format!("{} · 提取码: {code}", provider.name),
        None => format!("{} 链接", provider.name),
    };
    Some(SmartAction {
        kind: SmartKind::NetDisk,
        title,
        subtitle: url.to_string(),
        primary: SmartActionSpec {
            kind: "open_netdisk".into(),
            arg: serde_json::to_string(&request).ok()?,
        },
        secondary: extraction_code.as_ref().map(|code| SmartActionSpec {
            kind: "copy_text".into(),
            arg: code.clone(),
        }),
        preview_color: None,
        hex_color: None,
        rgb_color: None,
        hsl_color: None,
        extraction_code,
        target_path: None,
    })
}

// ---- 通用网址 ----

pub(crate) fn parse_web_link(text: &str) -> Option<reqwest::Url> {
    let text = text.trim();
    let explicit = text
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
        || text
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    let address = if explicit { text.split_once("://")?.1 } else { text };
    let authority = address.split(['/', '?', '#']).next()?;
    if authority.is_empty() || text.contains('\\') {
        return None;
    }
    if !explicit && !authority.contains(['.', ':']) && !authority.eq_ignore_ascii_case("localhost") {
        return None;
    }
    if text.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return None;
    }

    let raw_host = authority.rsplit('@').next()?;
    let url = if explicit {
        reqwest::Url::parse(text).ok()?
    } else if let Ok(ip) = address.parse::<std::net::Ipv6Addr>() {
        reqwest::Url::parse(&format!("http://[{ip}]")).ok()?
    } else {
        if authority.contains('@') || authority.ends_with(':') {
            return None;
        }
        let host_without_port = raw_host.split(':').next()?;
        let scheme = if raw_host.starts_with('[')
            || host_without_port.parse::<std::net::Ipv4Addr>().is_ok()
            || host_without_port.eq_ignore_ascii_case("localhost")
        {
            "http"
        } else {
            "https"
        };
        reqwest::Url::parse(&format!("{scheme}://{text}")).ok()?
    };

    let host = url.host_str()?;
    if host.parse::<std::net::Ipv4Addr>().is_ok() {
        raw_host.split(':').next()?.parse::<std::net::Ipv4Addr>().ok()?;
    } else if !host.starts_with('[') && !is_web_domain(host, explicit) {
        return None;
    }
    Some(url)
}

fn is_web_domain(host: &str, explicit: bool) -> bool {
    let domain = host.strip_suffix('.').unwrap_or(host);
    if domain.len() > 253 || !domain.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    }) {
        return false;
    }
    explicit || domain == "localhost" || domain.rsplit_once('.').is_some_and(|(_, suffix)| {
        suffix.starts_with("xn--")
            || (suffix.len() >= 2 && suffix.bytes().all(|byte| byte.is_ascii_alphabetic()))
    })
}

fn detect_general_url(text: &str) -> Option<SmartAction> {
    let url = parse_web_link(text)?;
    Some(SmartAction {
        kind: SmartKind::Url,
        title: format!("访问 {}", url.host_str()?),
        subtitle: url.to_string(),
        primary: SmartActionSpec { kind: "open_url".into(), arg: url.to_string() },
        secondary: None,
        preview_color: None,
        hex_color: None,
        rgb_color: None,
        hsl_color: None,
        extraction_code: None,
        target_path: None,
    })
}

// ---- 网盘客户端检测与启动 ----

const NETDISK_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);

struct CachedNetdiskInstall {
    checked_at: std::time::Instant,
    install: Option<NetdiskInstall>,
}

fn netdisk_install_cache(
) -> &'static std::sync::Mutex<std::collections::HashMap<&'static str, CachedNetdiskInstall>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<&'static str, CachedNetdiskInstall>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn cached_netdisk_install(
    provider: &'static NetdiskProvider,
    refresh: bool,
) -> Option<NetdiskInstall> {
    if !refresh {
        let cache = netdisk_install_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = cache.get(provider.id) {
            if entry.checked_at.elapsed() < NETDISK_CACHE_TTL {
                return entry.install.clone();
            }
        }
    }

    let install = detect_netdisk_install(provider);
    let mut cache = netdisk_install_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.insert(
        provider.id,
        CachedNetdiskInstall {
            checked_at: std::time::Instant::now(),
            install: install.clone(),
        },
    );
    install
}

fn invalidate_netdisk_install(provider_id: &str) {
    netdisk_install_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(provider_id);
}

/// 返回受支持网盘及本机 Windows 客户端安装状态。设置页可传 refresh=true 强制重扫。
pub fn netdisk_provider_statuses(refresh: bool) -> Vec<NetdiskProviderStatus> {
    NETDISK_PROVIDERS
        .iter()
        .map(|provider| {
            NetdiskProviderStatus {
                id: provider.id.to_string(),
                name: provider.name.to_string(),
                installed: cached_netdisk_install(provider, refresh).is_some(),
            }
        })
        .collect()
}

fn launch_netdisk_client(install: &NetdiskInstall, url: &str) -> Result<(), String> {
    let mut command = std::process::Command::new(&install.executable);
    let mut url_injected = false;
    for template_arg in &install.args_template {
        if template_arg.contains("%1") {
            command.arg(template_arg.replace("%1", url));
            url_injected = true;
        } else {
            command.arg(template_arg);
        }
    }
    if !url_injected {
        command.arg(url);
    }
    command.spawn().map(|_| ()).map_err(|error| error.to_string())
}

/// 执行 `open_netdisk` 动作。未检测到客户端时直接报错,不回退默认浏览器。
pub fn execute_netdisk(arg: &str) -> Result<(), String> {
    let request: NetdiskLaunchRequest =
        serde_json::from_str(arg).map_err(|error| format!("网盘动作参数无效: {error}"))?;
    let provider = provider_by_id(&request.provider)
        .ok_or_else(|| format!("不支持的网盘类型: {}", request.provider))?;
    let url = parse_web_link(&request.url).ok_or_else(|| "网盘链接格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("网盘链接协议无效".to_string());
    }
    let host = url.host_str().ok_or_else(|| "网盘链接缺少主机名".to_string())?;
    let url_provider =
        provider_for_host(host).ok_or_else(|| "链接不属于受支持的网盘".to_string())?;
    if url_provider.id != provider.id {
        return Err("网盘链接与客户端类型不匹配".to_string());
    }

    let code = match request
        .code
        .as_deref()
        .map(str::trim)
        .filter(|code| !code.is_empty())
    {
        Some(code)
            if code.len() <= 16 && code.bytes().all(|byte| byte.is_ascii_alphanumeric()) =>
        {
            Some(code.to_string())
        }
        Some(_) => return Err("提取码格式无效".to_string()),
        None => None,
    };
    let launch_url = netdisk_launch_url(&url, code.as_deref());
    let install = cached_netdisk_install(provider, false)
        .ok_or_else(|| format!("未检测到 {} Windows 客户端", provider.name))?;
    if let Err(error) = launch_netdisk_client(&install, &launch_url) {
        invalidate_netdisk_install(provider.id);
        return Err(format!("启动 {} 失败: {error}", provider.name));
    }
    Ok(())
}

fn expand_env_vars(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut remaining = input;
    while let Some(start) = remaining.find('%') {
        output.push_str(&remaining[..start]);
        let after = &remaining[start + 1..];
        let Some(end) = after.find('%') else {
            output.push_str(&remaining[start..]);
            return output;
        };
        let name = &after[..end];
        if !name.is_empty() {
            if let Ok(value) = std::env::var(name) {
                if !value.is_empty() {
                    output.push_str(&value);
                    remaining = &after[end + 1..];
                    continue;
                }
            }
        }
        output.push('%');
        output.push_str(name);
        output.push('%');
        remaining = &after[end + 1..];
    }
    output.push_str(remaining);
    output
}

#[cfg(windows)]
fn detect_netdisk_install(provider: &'static NetdiskProvider) -> Option<NetdiskInstall> {
    windows_netdisk::detect(provider)
}

#[cfg(not(windows))]
fn detect_netdisk_install(_provider: &'static NetdiskProvider) -> Option<NetdiskInstall> {
    None
}

#[cfg(windows)]
mod windows_netdisk {
    use super::{expand_env_vars, NetdiskInstall, NetdiskProvider};
    use std::path::PathBuf;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, REG_EXPAND_SZ, REG_NONE, REG_SZ,
    };

    pub(super) fn detect(provider: &NetdiskProvider) -> Option<NetdiskInstall> {
        find_protocol_install(provider)
            .or_else(|| find_app_path_install(provider))
            .or_else(|| find_filesystem_install(provider))
    }

    fn to_wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_registry_string(root: HKEY, subkey: &str, value_name: Option<&str>) -> Option<String> {
        let subkey_wide = to_wide(subkey);
        let mut key = HKEY::default();
        let opened = unsafe {
            RegOpenKeyExW(
                root,
                PCWSTR(subkey_wide.as_ptr()),
                0,
                KEY_QUERY_VALUE,
                &mut key,
            )
        };
        if opened != ERROR_SUCCESS {
            return None;
        }

        let empty_name = [0u16];
        let value_wide = value_name.map(to_wide);
        let value_ptr = PCWSTR(
            value_wide
                .as_ref()
                .map_or(empty_name.as_ptr(), |wide| wide.as_ptr()),
        );
        let mut value_type = REG_NONE;
        let mut size = 0u32;
        let query_size = unsafe {
            RegQueryValueExW(
                key,
                value_ptr,
                None,
                Some(&mut value_type),
                None,
                Some(&mut size),
            )
        };
        if query_size != ERROR_SUCCESS
            || size == 0
            || (value_type != REG_SZ && value_type != REG_EXPAND_SZ)
        {
            unsafe {
                let _ = RegCloseKey(key);
            }
            return None;
        }

        let mut buffer = vec![0u16; (size as usize + 1) / 2];
        let mut read_size = size;
        let query_data = unsafe {
            RegQueryValueExW(
                key,
                value_ptr,
                None,
                Some(&mut value_type),
                Some(buffer.as_mut_ptr().cast::<u8>()),
                Some(&mut read_size),
            )
        };
        unsafe {
            let _ = RegCloseKey(key);
        }
        if query_data != ERROR_SUCCESS {
            return None;
        }
        let mut chars = (read_size as usize / 2).min(buffer.len());
        while chars > 0 && buffer[chars - 1] == 0 {
            chars -= 1;
        }
        String::from_utf16(&buffer[..chars]).ok()
    }

    fn split_args(input: &str) -> Vec<String> {
        let mut args = Vec::new();
        let mut current = String::new();
        let mut in_quotes = false;
        for ch in input.chars() {
            match ch {
                '"' => in_quotes = !in_quotes,
                whitespace if whitespace.is_whitespace() && !in_quotes => {
                    if !current.is_empty() {
                        args.push(std::mem::take(&mut current));
                    }
                }
                other => current.push(other),
            }
        }
        if !current.is_empty() {
            args.push(current);
        }
        args
    }

    fn parse_handler_command(command: &str) -> Option<(PathBuf, Vec<String>)> {
        let trimmed = command.trim();
        let (executable_raw, rest) = if let Some(stripped) = trimmed.strip_prefix('"') {
            let end = stripped.find('"')?;
            (&stripped[..end], &stripped[end + 1..])
        } else {
            let lower = trimmed.to_ascii_lowercase();
            let end = lower.find(".exe")? + 4;
            (&trimmed[..end], &trimmed[end..])
        };
        let expanded = expand_env_vars(executable_raw.trim());
        let executable = PathBuf::from(expanded.trim_matches('"'));
        if executable.as_os_str().is_empty() || !executable.is_file() {
            return None;
        }
        Some((executable, split_args(rest)))
    }

    fn find_protocol_install(provider: &NetdiskProvider) -> Option<NetdiskInstall> {
        for scheme in provider.protocols {
            let candidates = [
                (HKEY_CLASSES_ROOT, format!(r"{scheme}\shell\open\command")),
                (
                    HKEY_CURRENT_USER,
                    format!(r"Software\Classes\{scheme}\shell\open\command"),
                ),
                (
                    HKEY_LOCAL_MACHINE,
                    format!(r"Software\Classes\{scheme}\shell\open\command"),
                ),
            ];
            for (root, subkey) in candidates {
                let Some(command) = read_registry_string(root, &subkey, None) else {
                    continue;
                };
                if let Some((executable, args_template)) = parse_handler_command(&command) {
                    return Some(NetdiskInstall {
                        executable,
                        args_template,
                    });
                }
            }
        }
        None
    }

    fn find_app_path_install(provider: &NetdiskProvider) -> Option<NetdiskInstall> {
        for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            for base in [
                r"Software\Microsoft\Windows\CurrentVersion\App Paths",
                r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths",
            ] {
                for exe_name in provider.executables {
                    let subkey = format!(r"{base}\{exe_name}");
                    let Some(raw) = read_registry_string(root, &subkey, None) else {
                        continue;
                    };
                    let expanded = expand_env_vars(raw.trim().trim_matches('"'));
                    let executable = PathBuf::from(expanded);
                    if executable.is_file() {
                        return Some(NetdiskInstall {
                            executable,
                            args_template: Vec::new(),
                        });
                    }
                }
            }
        }
        for exe_name in provider.executables {
            let subkey = format!(r"Applications\{exe_name}\shell\open\command");
            let Some(command) = read_registry_string(HKEY_CLASSES_ROOT, &subkey, None) else {
                continue;
            };
            if let Some((executable, args_template)) = parse_handler_command(&command) {
                return Some(NetdiskInstall {
                    executable,
                    args_template,
                });
            }
        }
        None
    }

    fn find_filesystem_install(provider: &NetdiskProvider) -> Option<NetdiskInstall> {
        for dir_template in provider.install_dirs {
            let expanded = expand_env_vars(dir_template);
            if expanded.contains('%') {
                continue;
            }
            let dir = PathBuf::from(expanded);
            if !dir.is_absolute() {
                continue;
            }
            for exe_name in provider.executables {
                let executable = dir.join(exe_name);
                if executable.is_file() {
                    return Some(NetdiskInstall {
                        executable,
                        args_template: Vec::new(),
                    });
                }
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: SmartToggles = SmartToggles { color: true, path: true, deep_link: true, netdisk: true, url: true };

    fn fake_install() -> NetdiskInstall {
        NetdiskInstall {
            executable: std::path::PathBuf::from(r"C:\fixture\NetdiskClient.exe"),
            args_template: vec!["%1".into()],
        }
    }

    fn detect_with_installed(
        text: &str,
        toggles: SmartToggles,
        for_toast: bool,
        installed_provider: Option<&str>,
    ) -> Option<SmartAction> {
        detect_with_lookup(text, toggles, for_toast, |provider| {
            (installed_provider == Some(provider.id)).then(fake_install)
        })
    }

    #[test]
    fn hex_color() {
        let a = detect("#FF8800", ALL, false).unwrap();
        assert!(matches!(a.kind, SmartKind::Color));
        assert_eq!(a.hex_color.as_deref(), Some("#FF8800"));
        assert_eq!(a.rgb_color.as_deref(), Some("rgb(255, 136, 0)"));
        // 短格式展开
        let a = detect("#F80", ALL, false).unwrap();
        assert_eq!(a.hex_color.as_deref(), Some("#FF8800"));
        // RGBA
        let a = detect("#FF880080", ALL, false).unwrap();
        assert_eq!(a.hex_color.as_deref(), Some("#FF880080"));
    }

    #[test]
    fn rgb_hsl_color() {
        let a = detect("rgb(255, 136, 0)", ALL, false).unwrap();
        assert_eq!(a.hex_color.as_deref(), Some("#FF8800"));
        let a = detect("hsl(32, 100%, 50%)", ALL, false).unwrap();
        assert_eq!(a.hex_color.as_deref(), Some("#FF8800"));
    }

    #[test]
    fn github_url_uses_generic_url_action() {
        let a = detect_with_installed(
            "https://github.com/yixing233/nexclip/issues",
            ALL,
            false,
            None,
        )
        .unwrap();
        assert_eq!(a.kind, SmartKind::Url);
        assert_eq!(a.title, "访问 github.com");
        assert_eq!(a.primary.kind, "open_url");
        assert_eq!(a.primary.arg, "https://github.com/yixing233/nexclip/issues");
        assert!(a.secondary.is_none());
        assert_eq!(serde_json::to_value(&a).unwrap()["kind"], "url");
    }

    #[test]
    fn netdisk_requires_installed_client_and_keeps_action_contract() {
        let text = "链接:https://pan.baidu.com/s/1abc 提取码:ab12 复制这段内容";
        let a = detect_with_installed(text, ALL, false, Some("baidu")).unwrap();
        assert_eq!(a.kind, SmartKind::NetDisk);
        assert_eq!(a.extraction_code.as_deref(), Some("ab12"));
        assert_eq!(a.title, "百度网盘 · 提取码: ab12");
        assert_eq!(a.primary.kind, "open_netdisk");
        let request: NetdiskLaunchRequest = serde_json::from_str(&a.primary.arg).unwrap();
        assert_eq!(request.provider, "baidu");
        assert_eq!(request.url, "https://pan.baidu.com/s/1abc?pwd=ab12");
        assert_eq!(request.code.as_deref(), Some("ab12"));
        let serialized = serde_json::to_value(&a.primary).unwrap();
        assert_eq!(serialized.as_object().unwrap().len(), 2);
        assert_eq!(serialized["kind"], "open_netdisk");
        assert_eq!(serialized["arg"], a.primary.arg);

        let a = detect_with_installed(
            "https://pan.quark.cn/s/1?pwd=xyz9",
            ALL,
            false,
            Some("quark"),
        )
        .unwrap();
        assert_eq!(a.extraction_code.as_deref(), Some("xyz9"));
        let request: NetdiskLaunchRequest = serde_json::from_str(&a.primary.arg).unwrap();
        assert_eq!(request.url, "https://pan.quark.cn/s/1?pwd=xyz9");
    }

    #[test]
    fn netdisk_without_client_does_not_create_a_card() {
        assert!(detect_with_installed("https://pan.baidu.com/s/1abc", ALL, false, None).is_none());
        assert!(detect_with_installed("pan.baidu.com/s/1abc", ALL, false, None).is_none());
    }

    #[test]
    fn netdisk_text_with_code_but_no_link_is_not_a_card() {
        for input in ["百度网盘 提取码：ab12", "百度网盘 code ab12", "pan.baidu.com 提取码 ab12"] {
            assert!(
                detect_with_installed(input, ALL, false, Some("baidu")).is_none(),
                "{input}"
            );
        }
    }

    #[test]
    fn netdisk_toggle_and_host_matching() {
        let off = SmartToggles { netdisk: false, ..ALL };
        assert!(detect_with_installed(
            "https://pan.baidu.com/s/1abc",
            off,
            true,
            Some("baidu")
        )
        .is_none());
        assert!(detect_with_installed(
            "https://pan.baidu.com/s/1abc",
            ALL,
            true,
            Some("baidu")
        )
        .is_some());
        assert_eq!(provider_for_host("www.alipan.com").unwrap().id, "aliyun");
        assert_eq!(provider_for_host("wwi.lanzoup.com").unwrap().id, "lanzou");
        assert!(provider_for_host("pan.baidu.com.evil.test").is_none());
        assert!(provider_for_host("lanzou.evil.com").is_none());
    }

    #[test]
    fn netdisk_launch_url_adds_pwd_once() {
        let url = parse_web_link("https://pan.baidu.com/s/1abc?foo=1").unwrap();
        assert_eq!(
            netdisk_launch_url(&url, Some("ab12")),
            "https://pan.baidu.com/s/1abc?foo=1&pwd=ab12"
        );
        let url = parse_web_link("https://pan.baidu.com/s/1abc?pwd=ab12").unwrap();
        assert_eq!(
            netdisk_launch_url(&url, Some("ab12")),
            "https://pan.baidu.com/s/1abc?pwd=ab12"
        );
    }

    #[test]
    fn netdisk_provider_catalog_and_request_validation() {
        let ids: Vec<&str> = NETDISK_PROVIDERS.iter().map(|provider| provider.id).collect();
        assert_eq!(
            ids,
            vec!["baidu", "aliyun", "quark", "123pan", "lanzou", "115", "tianyi", "xunlei"]
        );
        let status = NetdiskProviderStatus {
            id: "baidu".into(),
            name: "百度网盘".into(),
            installed: true,
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "id": "baidu",
                "name": "百度网盘",
                "installed": true
            })
        );
        let request = NetdiskLaunchRequest {
            provider: "baidu".into(),
            url: "https://pan.quark.cn/s/1abc".into(),
            code: None,
        };
        let error = execute_netdisk(&serde_json::to_string(&request).unwrap()).unwrap_err();
        assert!(error.contains("不匹配"));
    }

    #[test]
    fn netdisk_status_query_returns_full_catalog() {
        let statuses = netdisk_provider_statuses(true);
        assert_eq!(statuses.len(), NETDISK_PROVIDERS.len());
        assert_eq!(statuses[0].id, "baidu");
        assert_eq!(statuses[0].name, "百度网盘");
        assert_eq!(statuses.last().unwrap().id, "xunlei");
    }

    #[test]
    fn general_url() {
        for (input, expected) in [
            ("https://example.com/page?x=1", "https://example.com/page?x=1"),
            (" HTTP://Example.COM:8080/ ", "http://example.com:8080/"),
            ("example.com", "https://example.com/"),
            ("example.com:80/path", "https://example.com:80/path"),
            ("example.photography", "https://example.photography/"),
            ("archive.technology/download", "https://archive.technology/download"),
            ("例子.测试", "https://xn--fsqu00a.xn--0zwm56d/"),
            ("192.0.2.1", "http://192.0.2.1/"),
            ("192.0.2.1:443/path", "http://192.0.2.1:443/path"),
            ("2001:db8::1", "http://[2001:db8::1]/"),
            ("[2001:db8::1]:8080/api", "http://[2001:db8::1]:8080/api"),
            ("localhost:3000", "http://localhost:3000/"),
        ] {
            let action = detect(input, ALL, false).unwrap_or_else(|| panic!("Expected link: {input}"));
            assert_eq!(action.kind, SmartKind::Url, "{input}");
            assert_eq!(action.primary.arg, expected, "{input}");
        }

        for input in [
            "https://",
            "http:///example.com",
            "https://example.com prose",
            "ftp://example.com",
            "me@example.com",
            "1234",
            "192.168",
            "999.0.0.1",
            "example.com:65536",
            "-example.com",
            r"C:\folder\example.com",
        ] {
            assert!(parse_web_link(input).is_none(), "{input}");
        }
    }

    #[test]
    fn toggles_gate_toast() {
        let off = SmartToggles { color: false, path: false, deep_link: false, netdisk: false, url: false };
        // forToast=true 且开关关闭 → None;列表卡片(forToast=false)仍返回完整元数据
        assert!(detect("#FF8800", off, true).is_none());
        assert!(detect("#FF8800", off, false).is_some());
        let url_only = SmartToggles { color: false, path: false, deep_link: false, netdisk: false, url: true };
        assert!(detect("https://example.com", url_only, true).is_some());
        assert!(detect("#FF8800", url_only, true).is_none());
    }

    #[test]
    fn rejects_long_and_garbage() {
        assert!(detect("", ALL, false).is_none());
        assert!(detect(&"x".repeat(2001), ALL, false).is_none());
        assert!(detect("普通文本内容", ALL, false).is_none());
    }
}
