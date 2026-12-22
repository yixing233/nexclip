//! 全局热键:消息窗口线程 + RegisterHotKey,设置变更后可重注册。
//!
//! 与旧版 HotKeyService 一致:消息窗口(message-only)接收 WM_HOTKEY。
//! 线程模型:RegisterHotKey 必须在接收消息的线程上调用,
//! 因此重注册通过 WM_APP_RELOAD 投递回热键线程执行,不跨线程拿 HWND。

use std::sync::{mpsc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, SendInput, UnregisterHotKey, HOT_KEY_MODIFIERS, INPUT, INPUT_KEYBOARD,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, PostMessageW, RegisterClassW,
    TranslateMessage, MSG, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_HOTKEY, WNDCLASSW,
};

/// 热键动作(与旧版四个热键一一对应)。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    /// 呼出/隐藏剪贴板弹窗(Alt+V)
    Main,
    /// 打开设置(Alt+X)
    Settings,
    /// 打开最近复制的链接(Ctrl+Alt+O)
    OpenUrl,
    /// 置顶开关(Ctrl+Alt+T)
    Topmost,
    /// 截图(F1,可在设置中修改)
    Screenshot,
    /// 活屏快捷截图(Ctrl+Shift+F)
    ScreenshotScreen,
    /// 活动窗口快捷截图(Ctrl+Shift+W)
    ScreenshotWindow,
    /// 把剪贴板里的图片贴到屏幕(F3)
    PinFromClipboard,
    GlobalAnnotation,
}

/// 单个热键:修饰键 + 虚拟键码。
#[derive(Debug, Clone)]
pub struct HotkeySpec {
    pub action: HotkeyAction,
    /// MOD_ALT 0x1 / MOD_CONTROL 0x2 / MOD_SHIFT 0x4 / MOD_WIN 0x8
    pub modifiers: u32,
    pub vk: u32,
}

/// 解析 "Ctrl+Alt+V" 形式的热键串,返回 (修饰键, 虚拟键码)。
/// 解析失败返回 None(调用方回退默认键并告警)。
pub fn parse_hotkey(s: &str) -> Option<(u32, u32)> {
    const MOD_ALT: u32 = 0x0001;
    const MOD_CONTROL: u32 = 0x0002;
    const MOD_SHIFT: u32 = 0x0004;
    const MOD_WIN: u32 = 0x0008;

    let mut modifiers = 0u32;
    let mut vk: Option<u32> = None;
    for part in s.split('+') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let upper = p.to_ascii_uppercase();
        match upper.as_str() {
            "CTRL" | "CONTROL" => modifiers |= MOD_CONTROL,
            "ALT" => modifiers |= MOD_ALT,
            "SHIFT" => modifiers |= MOD_SHIFT,
            "WIN" | "SUPER" | "META" => modifiers |= MOD_WIN,
            _ => {
                let code = if let Some(rest) = upper.strip_prefix('F') {
                    // F 后必须跟数字才是功能键(F1-F24);裸 "F" 是字母 F
                    if rest.is_empty() {
                        0x46 // VK_F(字母 F)
                    } else {
                        let n: u32 = rest.parse().ok()?;
                        if !(1..=24).contains(&n) {
                            return None;
                        }
                        0x70 + n - 1 // F1-F24
                    }
                } else if upper.len() == 1 {
                    let c = upper.chars().next().unwrap();
                    if c.is_ascii_digit() {
                        0x30 + c.to_digit(10)? // 0-9
                    } else if c.is_ascii_alphabetic() {
                        'A' as u32 + (c as u32 - 'A' as u32) // A-Z
                    } else {
                        return None;
                    }
                } else {
                    return None;
                };
                if vk.is_some() {
                    return None; // 出现两个非修饰键
                }
                vk = Some(code);
            }
        }
    }
    let vk = vk?;
    Some((modifiers, vk))
}

/// 热键 id:按动作枚举值(稳定,重注册后不变)。
fn spec_id(spec: &HotkeySpec) -> i32 {
    match spec.action {
        HotkeyAction::Main => 1,
        HotkeyAction::Settings => 2,
        HotkeyAction::OpenUrl => 3,
        HotkeyAction::Topmost => 4,
        HotkeyAction::Screenshot => 5,
        HotkeyAction::ScreenshotScreen => 6,
        HotkeyAction::ScreenshotWindow => 7,
        HotkeyAction::PinFromClipboard => 8,
        HotkeyAction::GlobalAnnotation => 9,
    }
}

fn action_label(action: HotkeyAction) -> &'static str {
    match action {
        HotkeyAction::Main => "呼出剪贴板",
        HotkeyAction::Settings => "打开设置",
        HotkeyAction::OpenUrl => "打开复制的链接",
        HotkeyAction::Topmost => "置顶开关",
        HotkeyAction::Screenshot => "截图",
        HotkeyAction::ScreenshotScreen => "截取光标所在屏幕",
        HotkeyAction::ScreenshotWindow => "截取活动窗口",
        HotkeyAction::PinFromClipboard => "剪贴板贴图",
        HotkeyAction::GlobalAnnotation => "全局批注",
    }
}

fn key_label(vk: u32) -> String {
    match vk {
        0x30..=0x39 | 0x41..=0x5A => char::from_u32(vk).unwrap_or('?').to_string(),
        0x70..=0x87 => format!("F{}", vk - 0x6F),
        _ => format!("VK_{vk:02X}"),
    }
}

fn combo_label(spec: &HotkeySpec) -> String {
    let mut parts = Vec::new();
    if spec.modifiers & 0x0002 != 0 {
        parts.push("Ctrl".to_string());
    }
    if spec.modifiers & 0x0001 != 0 {
        parts.push("Alt".to_string());
    }
    if spec.modifiers & 0x0004 != 0 {
        parts.push("Shift".to_string());
    }
    if spec.modifiers & 0x0008 != 0 {
        parts.push("Win".to_string());
    }
    parts.push(key_label(spec.vk));
    parts.join("+")
}

fn validate_specs(specs: &[HotkeySpec]) -> Result<(), String> {
    for (index, spec) in specs.iter().enumerate() {
        if spec.vk == 0 || spec.modifiers & !0x000Fu32 != 0 {
            return Err(format!("“{}”热键键值无效", action_label(spec.action)));
        }
        if let Some(other) = specs[..index].iter().find(|other| {
            other.modifiers == spec.modifiers && other.vk == spec.vk
        }) {
            return Err(format!(
                "热键冲突：“{}”与“{}”都设置为 {}",
                action_label(other.action),
                action_label(spec.action),
                combo_label(spec),
            ));
        }
    }
    Ok(())
}

fn is_hotkey_conflict(error: &windows::core::Error) -> bool {
    error.code().0 & 0xFFFF == 1409
}

static SPECS: Mutex<Vec<HotkeySpec>> = Mutex::new(Vec::new());
static HANDLER: OnceLock<Box<dyn Fn(HotkeyAction) + Send + Sync>> = OnceLock::new();
static HOTKEY_HWND: OnceLock<usize> = OnceLock::new();
/// 待重注册的热键集合(reload → 消息循环线程取出执行)
static PENDING_RELOAD: Mutex<
    Option<(Vec<HotkeySpec>, mpsc::SyncSender<Result<(), String>>)>,
> = Mutex::new(None);
const WM_APP_RELOAD: u32 = WM_APP + 1;
const WM_APP_FOREGROUND: u32 = WM_APP + 2;
static EXCLUDED_APPS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static PAUSED: AtomicBool = AtomicBool::new(false);

fn notify_foreground() {
    if let Some(&hwnd) = HOTKEY_HWND.get() {
        unsafe {
            let _ = PostMessageW(HWND(hwnd as *mut _), WM_APP_FOREGROUND, WPARAM(0), LPARAM(0));
        }
    }
}

pub fn set_excluded_apps(apps: &[String]) {
    let mut current = EXCLUDED_APPS.lock().unwrap_or_else(|p| p.into_inner());
    if *current == apps { return; }
    *current = apps.to_vec();
    drop(current);
    notify_foreground();
}

unsafe extern "system" fn foreground_changed(
    _: windows::Win32::UI::Accessibility::HWINEVENTHOOK, _: u32, _: HWND,
    _: i32, _: i32, _: u32, _: u32,
) {
    notify_foreground();
}

fn excluded(apps: &[String], foreground: &str) -> bool {
    !foreground.is_empty() && apps.iter().any(|name| {
        let name = name.trim().rsplit(['/', '\\']).next().unwrap_or("");
        name.eq_ignore_ascii_case(foreground)
    })
}

// 在注册热键的线程上释放系统占用，前台应用可直接收到按键。
unsafe fn sync_foreground(hwnd: HWND) -> bool {
    let apps = EXCLUDED_APPS.lock().unwrap_or_else(|p| p.into_inner());
    let pause = !apps.is_empty() && excluded(&apps, &crate::screenshot::window_probe::foreground_name());
    drop(apps);
    if PAUSED.swap(pause, Ordering::Relaxed) != pause {
        let specs = SPECS.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if pause {
            for spec in &specs { let _ = UnregisterHotKey(hwnd, spec_id(spec)); }
        } else {
            register_initial(hwnd, &specs);
        }
    }
    pause
}

const CLASS_NAME: &[u16] = &[
    b'N' as u16,
    b'e' as u16,
    b'x' as u16,
    b'C' as u16,
    b'l' as u16,
    b'i' as u16,
    b'p' as u16,
    b'H' as u16,
    b'K' as u16,
    0,
];

/// 启动热键线程并注册初始热键集合。`handler` 在热键触发时被调用(热键线程内)。
pub fn start<F>(specs: Vec<HotkeySpec>, handler: F) -> Result<(), String>
where
    F: Fn(HotkeyAction) + Send + Sync + 'static,
{
    let _ = HANDLER.set(Box::new(handler));
    std::thread::Builder::new()
        .name("hotkey".into())
        .spawn(move || unsafe { run_thread(specs) })
        .map_err(|e| e.to_string())?;
    Ok(())
}

unsafe fn run_thread(specs: Vec<HotkeySpec>) {
    let hinstance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
    let class_name = PCWSTR(CLASS_NAME.as_ptr());

    let wc = WNDCLASSW {
        lpfnWndProc: Some(wnd_proc),
        hInstance: hinstance,
        lpszClassName: class_name,
        ..Default::default()
    };
    RegisterClassW(&wc);

    // 消息窗口:不显示、不进任务栏,仅接收 WM_HOTKEY
    let hwnd = CreateWindowExW(
        WINDOW_EX_STYLE::default(),
        class_name,
        PCWSTR::null(),
        WINDOW_STYLE::default(),
        0,
        0,
        0,
        0,
        None,
        None,
        hinstance,
        None,
    )
    .unwrap_or_default();

    if hwnd.is_invalid() {
        log::error!("热键消息窗口创建失败");
        return;
    }

    let _ = HOTKEY_HWND.set(hwnd.0 as usize);
    register_initial(hwnd, &specs);
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent};
    use windows::Win32::UI::WindowsAndMessaging::{EVENT_SYSTEM_FOREGROUND, WINEVENT_OUTOFCONTEXT};
    let hook = SetWinEventHook(
        EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None,
        Some(foreground_changed), 0, 0, WINEVENT_OUTOFCONTEXT,
    );
    if hook.is_invalid() {
        log::warn!("无法订阅前台窗口变化，使用定时检查");
        let _ = windows::Win32::UI::WindowsAndMessaging::SetTimer(hwnd, 1, 300, None);
    }
    sync_foreground(hwnd);

    // 阻塞消息循环
    let mut msg = MSG::default();
    while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
        let _ = TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    if !hook.is_invalid() { let _ = UnhookWinEvent(hook); }
}

unsafe fn register_all(hwnd: HWND, specs: &[HotkeySpec]) -> Result<(), String> {
    validate_specs(specs)?;
    const MOD_NOREPEAT: HOT_KEY_MODIFIERS = HOT_KEY_MODIFIERS(0x4000);
    let previous = SPECS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();

    // 先注销旧注册，再原子地尝试整套新热键；任一项失败就恢复旧注册。
    for spec in &previous {
        let _ = UnregisterHotKey(hwnd, spec_id(spec));
    }
    let mut registered = Vec::with_capacity(specs.len());
    for spec in specs {
        let id = spec_id(spec);
        match RegisterHotKey(
            hwnd,
            id,
            HOT_KEY_MODIFIERS(spec.modifiers) | MOD_NOREPEAT,
            spec.vk,
        ) {
            Ok(()) => {
                log::info!("热键注册成功: {:?}", spec.action);
                registered.push(spec.clone());
            }
            Err(error) => {
                for done in &registered {
                    let _ = UnregisterHotKey(hwnd, spec_id(done));
                }
                let mut restored = Vec::with_capacity(previous.len());
                for old in &previous {
                    match RegisterHotKey(
                        hwnd,
                        spec_id(old),
                        HOT_KEY_MODIFIERS(old.modifiers) | MOD_NOREPEAT,
                        old.vk,
                    ) {
                        Ok(()) => restored.push(old.clone()),
                        Err(restore_error) => {
                            log::error!("恢复热键失败({:?}): {restore_error}", old.action);
                        }
                    }
                }
                *SPECS.lock().unwrap_or_else(|p| p.into_inner()) = restored;
                let combo = combo_label(spec);
                let message = if is_hotkey_conflict(&error) {
                    format!(
                        "热键冲突：{} 已被其他程序占用（{}）",
                        combo,
                        action_label(spec.action)
                    )
                } else {
                    format!(
                        "热键注册失败：{}（{}，{error}）",
                        combo,
                        action_label(spec.action)
                    )
                };
                log::warn!("{message}");
                return Err(message);
            }
        }
    }
    *SPECS.lock().unwrap_or_else(|p| p.into_inner()) = registered;
    Ok(())
}

unsafe fn register_initial(hwnd: HWND, specs: &[HotkeySpec]) {
    const MOD_NOREPEAT: HOT_KEY_MODIFIERS = HOT_KEY_MODIFIERS(0x4000);
    let mut registered = Vec::new();
    for spec in specs {
        match RegisterHotKey(
            hwnd,
            spec_id(spec),
            HOT_KEY_MODIFIERS(spec.modifiers) | MOD_NOREPEAT,
            spec.vk,
        ) {
            Ok(()) => registered.push(spec.clone()),
            Err(error) => {
                log::warn!(
                    "初始热键注册失败({}: {}): {error}",
                    action_label(spec.action),
                    combo_label(spec)
                );
            }
        }
    }
    *SPECS.lock().unwrap_or_else(|p| p.into_inner()) = registered;
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_APP_FOREGROUND || msg == windows::Win32::UI::WindowsAndMessaging::WM_TIMER {
        sync_foreground(hwnd);
        return LRESULT(0);
    }
    if msg == WM_APP_RELOAD {
        if let Some((new_specs, reply)) = PENDING_RELOAD
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let result = register_all(hwnd, &new_specs);
            PAUSED.store(false, Ordering::Relaxed);
            sync_foreground(hwnd);
            let _ = reply.send(result);
        }
        return LRESULT(0);
    }
    if msg == WM_HOTKEY {
        if sync_foreground(hwnd) { return LRESULT(0); }
        let id = wparam.0 as i32;
        let action = SPECS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .find(|s| spec_id(s) == id)
            .map(|s| s.action);
        if let (Some(action), Some(handler)) = (action, HANDLER.get()) {
            log::info!("全局热键触发: {action:?}");
            handler(action);
        }
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// 设置变更后重注册热键(向热键线程投递 WM_APP_RELOAD;注册必须在该线程执行)。
pub fn reload(specs: Vec<HotkeySpec>) -> Result<(), String> {
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    *PENDING_RELOAD.lock().unwrap_or_else(|p| p.into_inner()) = Some((specs, reply_tx));

    let mut hwnd = HOTKEY_HWND.get().copied();
    for _ in 0..100 {
        if hwnd.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
        hwnd = HOTKEY_HWND.get().copied();
    }
    let Some(hwnd) = hwnd else {
        let _ = PENDING_RELOAD.lock().unwrap_or_else(|p| p.into_inner()).take();
        return Err("热键服务尚未就绪，请稍后重试".into());
    };

    if let Err(error) = unsafe {
        PostMessageW(
            HWND(hwnd as *mut core::ffi::c_void),
            WM_APP_RELOAD,
            WPARAM(0),
            LPARAM(0),
        )
    } {
        let _ = PENDING_RELOAD.lock().unwrap_or_else(|p| p.into_inner()).take();
        return Err(format!("投递热键更新失败：{error}"));
    }

    match reply_rx.recv_timeout(Duration::from_secs(3)) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let _ = PENDING_RELOAD.lock().unwrap_or_else(|p| p.into_inner()).take();
            Err("热键更新超时，请重试".into())
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("热键线程已停止".into()),
    }
}

/// 全部修饰键抬起(粘贴前调用,避免 Ctrl+V 与按住的修饰键冲突)。
pub unsafe fn all_keys_up() {
    let mut inputs = [
        key_input(VK_CONTROL, KEYEVENTF_KEYUP),
        key_input(VK_MENU, KEYEVENTF_KEYUP),
        key_input(VK_SHIFT, KEYEVENTF_KEYUP),
    ];
    SendInput(&mut inputs, std::mem::size_of::<INPUT>() as i32);
}

unsafe fn key_input(
    vk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY,
    flags: KEYBD_EVENT_FLAGS,
) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: windows::Win32::UI::Input::KeyboardAndMouse::INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foreground_exclusions_match_whole_process_names() {
        let apps = vec![" game.EXE ".to_owned(), r"C:\Apps\Paint.exe".to_owned()];
        assert!(excluded(&apps, "Game.exe"));
        assert!(excluded(&apps, "paint.exe"));
        assert!(!excluded(&apps, "mygame.exe"));
        assert!(!excluded(&apps, ""));
    }

    #[test]
    fn reload_releases_screenshot_pin_and_annotation_shortcuts() {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{DestroyWindow, HWND_MESSAGE};

        unsafe {
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                PCWSTR::null(),
                WINDOW_STYLE::default(),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            )
            .unwrap();
            let actions = [
                HotkeyAction::Screenshot,
                HotkeyAction::ScreenshotScreen,
                HotkeyAction::ScreenshotWindow,
                HotkeyAction::PinFromClipboard,
                HotkeyAction::GlobalAnnotation,
            ];
            let specs: Vec<_> = actions
                .into_iter()
                .enumerate()
                .map(|(index, action)| HotkeySpec {
                    action,
                    modifiers: 0x0007,
                    vk: 0x7C + index as u32,
                })
                .collect();
            register_all(hwnd, &specs).unwrap();
            assert_eq!(SPECS.lock().unwrap().len(), specs.len());
            register_all(hwnd, &specs).unwrap();
            assert_eq!(SPECS.lock().unwrap().len(), specs.len());
            register_all(hwnd, &[]).unwrap();
            for spec in &specs {
                assert!(
                    RegisterHotKey(
                        None,
                        spec_id(spec),
                        HOT_KEY_MODIFIERS(spec.modifiers),
                        spec.vk
                    )
                    .is_ok(),
                    "old shortcut is still registered: {:?}",
                    spec.action
                );
                UnregisterHotKey(None, spec_id(spec)).unwrap();
            }
            DestroyWindow(hwnd).unwrap();
        }
    }

    #[test]
    fn parse_basic() {
        assert_eq!(parse_hotkey("Alt+V"), Some((0x0001, 'V' as u32)));
        assert_eq!(parse_hotkey("Ctrl+Alt+O"), Some((0x0003, 'O' as u32)));
        assert_eq!(parse_hotkey("Ctrl+Shift+T"), Some((0x0006, 'T' as u32)));
        assert_eq!(parse_hotkey("Win+D"), Some((0x0008, 'D' as u32)));
        assert_eq!(parse_hotkey("F5"), Some((0, 0x74)));
        assert_eq!(parse_hotkey("Ctrl+F12"), Some((0x0002, 0x7B)));
        assert_eq!(parse_hotkey("Alt+0"), Some((0x0001, 0x30)));
        // 大小写不敏感
        assert_eq!(parse_hotkey("alt+v"), parse_hotkey("ALT+V"));
    }

    #[test]
    fn parse_rejects_garbage() {
        assert_eq!(parse_hotkey(""), None);
        assert_eq!(parse_hotkey("Alt"), None);
        assert_eq!(parse_hotkey("Ctrl+Alt"), None);
        assert_eq!(parse_hotkey("Ctrl+AB"), None);
        assert_eq!(parse_hotkey("Alt+V+X"), None);
        assert_eq!(parse_hotkey("Alt+F99"), None);
        assert_eq!(parse_hotkey("Ctrl+中"), None);
    }

    #[test]
    fn validate_rejects_internal_conflict() {
        let specs = [
            HotkeySpec {
                action: HotkeyAction::Main,
                modifiers: 0x0003,
                vk: 0x41,
            },
            HotkeySpec {
                action: HotkeyAction::Settings,
                modifiers: 0x0003,
                vk: 0x41,
            },
        ];
        let error = validate_specs(&specs).unwrap_err();
        assert!(error.contains("热键冲突"));
    }
}
