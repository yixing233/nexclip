//! 可见顶层窗口枚举(供截图覆盖窗悬停高亮与点击自动选区)。
//!
//! 过滤:可见、非最小化、根窗口、非 DWM cloaked;
//! 矩形优先 DWMWA_EXTENDED_FRAME_BOUNDS(比 GetWindowRect 更贴合视觉边界)。

use super::WindowRectDto;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ChildWindowFromPointEx, EnumWindows, FindWindowExW, GetAncestor, GetClassNameW, GetLayeredWindowAttributes,
    GetWindowLongW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed,
    CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GA_ROOT, GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TRANSPARENT,
};

// 计算器等 UWP 应用由系统托管，实际应用进程属于其 CoreWindow 子窗口。
pub(super) fn screenshot_source_path(hwnd: HWND) -> Option<String> {
    use crate::platform::monitor::window_process_path;
    let path = window_process_path(hwnd)?;
    Some(resolve_frame_host(path, || {
        let child = unsafe {
            FindWindowExW(hwnd, None, windows::core::w!("Windows.UI.Core.CoreWindow"), None)
        }.ok()?;
        window_process_path(child)
    }))
}

fn resolve_frame_host(path: String, child_path: impl FnOnce() -> Option<String>) -> String {
    if std::path::Path::new(&path).file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
    {
        return child_path().unwrap_or(path);
    }
    path
}

// DWM 始终返回物理像素，GetWindowRect / ScreenToClient 则由调用线程的 DPI 上下文决定。
// 只在同步查询期间切换，返回线程池之前恢复。
pub(super) struct PhysicalPixels(DPI_AWARENESS_CONTEXT);

impl PhysicalPixels {
    pub(super) fn enter() -> Self {
        Self(unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) })
    }
}

impl Drop for PhysicalPixels {
    fn drop(&mut self) {
        // -1 是有效的 DPI_AWARENESS_CONTEXT_UNAWARE，只有 NULL 表示切换失败。
        if !self.0 .0.is_null() {
            unsafe {
                SetThreadDpiAwarenessContext(self.0);
            }
        }
    }
}

struct HitTest {
    point: POINT,
    overlay: isize,
    hit: Option<(HWND, RECT)>,
}

pub(super) fn contains(r: &RECT, p: POINT) -> bool {
    p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom
}

unsafe extern "system" fn hit_test(hwnd: HWND, data: LPARAM) -> BOOL {
    let test = &mut *(data.0 as *mut HitTest);
    let mut bounds = RECT::default();
    if hwnd.0 as isize != test.overlay
        && IsWindowVisible(hwnd).as_bool()
        && GetWindowRect(hwnd, &mut bounds).is_ok()
        && contains(&bounds, test.point)
    {
        test.hit = visible_bounds(hwnd)
            .filter(|r| contains(r, test.point))
            .map(|r| (hwnd, r));
    }
    BOOL::from(test.hit.is_none())
}

/// 取覆盖窗下的窗口和各级子窗口。保留整个路径，让滚轮切换不需要再查询系统。
pub(super) fn native_path(point: POINT, overlay: isize) -> Option<(isize, Vec<RECT>)> {
    let _dpi = PhysicalPixels::enter();
    unsafe {
        let mut test = HitTest {
            point,
            overlay,
            hit: None,
        };
        let _ = EnumWindows(Some(hit_test), LPARAM(&mut test as *mut _ as isize));
        let (root, rect) = test.hit?;
        let mut path = vec![rect];
        let mut hwnd = root;
        for _ in 0..16 {
            let mut client = point;
            if !windows::Win32::Graphics::Gdi::ScreenToClient(hwnd, &mut client).as_bool() {
                break;
            }
            let child =
                ChildWindowFromPointEx(hwnd, client, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
            let mut bounds = RECT::default();
            if child.is_invalid() || child == hwnd || GetWindowRect(child, &mut bounds).is_err() {
                break;
            }
            hwnd = child;
            let Some(clipped) = clip_candidate(*path.last()?, bounds, point) else {
                break;
            };
            if clipped != *path.last()? {
                path.push(clipped);
            }
        }
        Some((root.0 as isize, path))
    }
}

pub(super) fn clip_candidate(parent: RECT, child: RECT, p: POINT) -> Option<RECT> {
    let rect = RECT {
        left: parent.left.max(child.left),
        top: parent.top.max(child.top),
        right: parent.right.min(child.right),
        bottom: parent.bottom.min(child.bottom),
    };
    (contains(&rect, p) && rect.right - rect.left >= 4 && rect.bottom - rect.top >= 4)
        .then_some(rect)
}

/// 冻结画面时只记录 Z 序和边界。无标题窗口（包括任务栏）同样可选。
pub(super) fn visible_windows() -> Vec<WindowRectDto> {
    let _dpi = PhysicalPixels::enter();
    let mut windows = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut windows as *mut _ as isize));
    }
    windows
}

unsafe extern "system" fn enum_proc(hwnd: HWND, data: LPARAM) -> BOOL {
    if let Some(r) = visible_bounds(hwnd) {
        let windows = &mut *(data.0 as *mut Vec<WindowRectDto>);
        windows.push(WindowRectDto {
            x: r.left,
            y: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        });
    }
    BOOL(1)
}

// 远控遮罩、手写画布等全屏穿透层排在真正的应用前面。保留普通置顶/半透明窗口。
fn passthrough_layer(style: u32) -> bool {
    style & WS_EX_TRANSPARENT.0 != 0 && style & (WS_EX_LAYERED.0 | WS_EX_NOACTIVATE.0) != 0
}

unsafe fn invisible_layer(hwnd: HWND) -> bool {
    let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if passthrough_layer(style) {
        return true;
    }
    let mut alpha = 255;
    let mut flags = Default::default();
    style & WS_EX_LAYERED.0 != 0
        && GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
        && flags.contains(LWA_ALPHA)
        && alpha == 0
}

unsafe fn visible_bounds(hwnd: HWND) -> Option<RECT> {
    if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || invisible_layer(hwnd) {
        return None;
    }
    // 根窗口(排除 WS_CHILD)
    let root = GetAncestor(hwnd, GA_ROOT);
    if root != hwnd {
        return None;
    }
    // 桌面壳窗口过滤:Progman/WorkerW 是"桌面"本身,不排除会让悬停高亮铺满全屏
    let mut cls = [0u16; 64];
    let cn = GetClassNameW(hwnd, &mut cls);
    let class = String::from_utf16_lossy(&cls[..cn.min(64) as usize]);
    if matches!(class.as_str(), "Progman" | "WorkerW") {
        return None;
    }
    // DWM cloaked(UWP 挂起窗口等)过滤
    let mut cloaked: u32 = 0;
    if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4).is_ok()
        && cloaked != 0
    {
        return None;
    }
    let rect = frame_bounds(hwnd)?;
    (rect.right - rect.left >= 4 && rect.bottom - rect.top >= 4).then_some(rect)
}

/// DWM 给出的可见边界不含最大化窗口的隐形缩放边框。只有回退到原始矩形时
/// 才按当前显示器工作区裁切，保留真正全屏窗口以及非最大化跨屏窗口。
pub(super) unsafe fn frame_bounds(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut rect as *mut RECT as *mut _,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_ok()
        && rect.right > rect.left
        && rect.bottom > rect.top
    {
        return Some(rect);
    }
    GetWindowRect(hwnd, &mut rect).ok()?;
    if IsZoomed(hwnd).as_bool() {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(monitor, &mut info).as_bool() && rect != info.rcMonitor {
            let work = info.rcWork;
            rect.left = rect.left.max(work.left);
            rect.top = rect.top.max(work.top);
            rect.right = rect.right.min(work.right);
            rect.bottom = rect.bottom.min(work.bottom);
        }
    }
    (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
}

/// 进程友好名(QueryFullProcessImageNameW 文件名部分)。
pub fn foreground_name() -> String {
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(
            windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow(),
            Some(&mut pid),
        );
        process_name_by_pid(pid)
    }
}

fn process_name_by_pid(pid: u32) -> String {
    unsafe {
        if pid == 0 {
            return String::new();
        }
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 1024];
        let mut len: u32 = 1024;
        let name = if windows::Win32::System::Threading::QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok()
        {
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            full.rsplit(['\\', '/']).next().unwrap_or("").to_string()
        } else {
            String::new()
        };
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        name
    }
}

/// 模块句柄(钩子等模块级资源用)。
pub fn module_handle() -> windows::Win32::Foundation::HINSTANCE {
    unsafe { GetModuleHandleW(None).unwrap_or_default().into() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::{WS_EX_TOOLWINDOW, WS_EX_TOPMOST};

    #[test]
    fn only_uwp_frame_hosts_use_the_core_window_source() {
        let host = r"C:\Windows\System32\ApplicationFrameHost.exe";
        let app = r"C:\Apps\CalculatorApp.exe";
        assert_eq!(resolve_frame_host(host.into(), || Some(app.into())), app);
        assert_eq!(resolve_frame_host(host.to_lowercase(), || None), host.to_lowercase());
        assert_eq!(resolve_frame_host(app.into(), || panic!("unexpected lookup")), app);
    }

    #[test]
    fn probing_restores_thread_dpi() {
        use windows::Win32::UI::HiDpi::*;
        unsafe {
            let _restore =
                PhysicalPixels(SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_UNAWARE));
            {
                let _scope = PhysicalPixels::enter();
                assert!(AreDpiAwarenessContextsEqual(
                    GetThreadDpiAwarenessContext(),
                    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                )
                .as_bool());
            }
            assert!(AreDpiAwarenessContextsEqual(
                GetThreadDpiAwarenessContext(),
                DPI_AWARENESS_CONTEXT_UNAWARE
            )
            .as_bool());
        }
    }

    #[test]
    fn skips_click_through_surfaces_but_keeps_floating_windows() {
        let overlay = WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
        assert!(passthrough_layer(overlay.0));
        assert!(passthrough_layer((overlay | WS_EX_LAYERED).0));
        assert!(passthrough_layer((WS_EX_LAYERED | WS_EX_TRANSPARENT).0));
        assert!(!passthrough_layer(
            (WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW).0
        ));
        assert!(!passthrough_layer(WS_EX_NOACTIVATE.0));
    }

    #[test]
    fn zero_alpha_window_is_not_a_capture_target() {
        use windows::core::w;
        use windows::Win32::Foundation::COLORREF;
        use windows::Win32::UI::WindowsAndMessaging::*;
        unsafe {
            let host = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                10,
                10,
                400,
                200,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            SetLayeredWindowAttributes(host, COLORREF(0), 0, LWA_ALPHA).unwrap();
            let _ = ShowWindow(host, SW_SHOWNOACTIVATE);
            let hit = visible_bounds(host);
            DestroyWindow(host).unwrap();
            assert!(hit.is_none());
        }
    }
}
