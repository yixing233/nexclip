//! 截图覆盖窗的显隐和鼠标穿透必须一起管理。Tao 在已创建的窗口上调用
//! show 或更新可见窗口的穿透属性都会走 SW_SHOW，依次激活每块屏幕。
use tauri::WebviewWindow;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowLongPtrW, IsWindowVisible, SetForegroundWindow,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_TOPMOST, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, WS_EX_LAYERED, WS_EX_TRANSPARENT,
};

use super::FrozenFrame;

fn handle(window: &WebviewWindow) -> Result<HWND, String> {
    window.hwnd().map(|h| HWND(h.0)).map_err(|e| e.to_string())
}

fn set_passthrough(hwnd: HWND, enabled: bool) -> Result<(), String> {
    let mask = (WS_EX_LAYERED | WS_EX_TRANSPARENT).0 as isize;
    unsafe {
        let old = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let new = if enabled { old | mask } else { old & !mask };
        if old != new {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new);
            if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & mask != new & mask {
                return Err("无法切换截图窗口的鼠标穿透状态".into());
            }
        }
    }
    Ok(())
}

pub(crate) fn passthrough(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
    set_passthrough(handle(window)?, enabled)
}

fn show_passive(hwnd: HWND, frame: Option<&FrozenFrame>) -> Result<(), String> {
    let mut flags = SWP_SHOWWINDOW | SWP_NOACTIVATE;
    let (x, y, width, height) = match frame {
        Some(f) => (f.x, f.y, f.width as i32, f.height as i32),
        None => {
            flags |= SWP_NOMOVE | SWP_NOSIZE;
            (0, 0, 0, 0)
        }
    };
    unsafe { SetWindowPos(hwnd, HWND_TOPMOST, x, y, width, height, flags) }
        .map_err(|e| e.to_string())
}

pub(super) fn stage(window: &WebviewWindow, frame: Option<&FrozenFrame>) -> Result<(), String> {
    let hwnd = handle(window)?;
    set_passthrough(hwnd, true)?;
    show_passive(hwnd, frame)
}

pub(super) fn hide(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = handle(window)?;
    unsafe {
        let _ = ShowWindow(hwnd, SW_HIDE);
    }
    Ok(())
}

pub(super) fn restore(window: &WebviewWindow) -> Result<(), String> {
    show_passive(handle(window)?, None)
}

pub(super) fn focus_if_unchanged(window: &WebviewWindow, previous: HWND) {
    let Ok(hwnd) = handle(window) else { return };
    unsafe {
        if IsWindowVisible(hwnd).as_bool() && GetForegroundWindow() == previous {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::UI::Input::KeyboardAndMouse::GetActiveWindow;
    use windows::Win32::UI::WindowsAndMessaging::*;

    #[test]
    fn two_passive_overlays_do_not_activate_while_loading_or_enabling_input() {
        unsafe {
            let active = GetActiveWindow();
            let windows = [0, 1].map(|_| {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    w!("STATIC"),
                    w!(""),
                    WS_POPUP,
                    -30000,
                    -30000,
                    2,
                    2,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap()
            });
            for hwnd in windows {
                set_passthrough(hwnd, true).unwrap();
                show_passive(hwnd, None).unwrap();
                assert!(IsWindowVisible(hwnd).as_bool());
                assert_eq!(GetActiveWindow(), active);
            }
            for hwnd in windows {
                set_passthrough(hwnd, false).unwrap();
                assert_eq!(GetActiveWindow(), active);
                assert_ne!(
                    GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW.0 as isize,
                    0
                );
                DestroyWindow(hwnd).unwrap();
            }
        }
    }
}
