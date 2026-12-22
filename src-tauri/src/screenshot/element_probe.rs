//! 命中测试只读取可见边界与控件类型，不读取任何控件文本。
//! 先找到覆盖窗下的 HWND，再从该 HWND 遍历 UIA，避免 ElementFromPoint 命中覆盖窗。

use super::window_probe::{clip_candidate, native_path};
use std::sync::{mpsc, OnceLock};
use std::time::Duration;
use tokio::sync::oneshot;
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::*;

struct Request {
    root: isize,
    revision: u64,
    bounds: RECT,
    point: POINT,
    reply: oneshot::Sender<Vec<RECT>>,
}

static WORKER: OnceLock<Option<mpsc::SyncSender<Request>>> = OnceLock::new();

fn area(r: &RECT) -> i64 {
    i64::from(r.right - r.left) * i64::from(r.bottom - r.top)
}

// 原生子窗口和 UIA 节点可能指向相同区域。保留严格嵌套的边界。
fn merge(mut native: Vec<RECT>, controls: Vec<RECT>) -> Vec<RECT> {
    native.extend(controls);
    native.sort_by_key(|r| std::cmp::Reverse(area(r)));
    let mut path: Vec<RECT> = Vec::new();
    for r in native {
        if let Some(prev) = path.last() {
            if prev.left > r.left || prev.top > r.top || prev.right < r.right || prev.bottom < r.bottom {
                continue;
            }
            if r.left - prev.left <= 1 && r.top - prev.top <= 1
                && prev.right - r.right <= 1 && prev.bottom - r.bottom <= 1 {
                continue;
            }
        }
        path.push(r);
    }
    path
}

pub async fn path_at(x: i32, y: i32, overlay: isize, revision: u64, detailed: bool) -> Option<Vec<[i32; 4]>> {
    if !super::capture_is_current(revision) { return None; }
    let point = POINT { x, y };
    let (root, mut path) = native_path(point, overlay)?;
    if detailed {
        let worker = WORKER.get_or_init(|| {
            let (tx, rx) = mpsc::sync_channel(1);
            std::thread::Builder::new().name("screenshot-uia".into())
                .spawn(move || worker_loop(rx)).ok()?;
            Some(tx)
        });
        if let Some(worker) = worker {
            let (reply, rx) = oneshot::channel();
            let req = Request { root, revision, bounds: path[0], point, reply };
            // 不让慢速或失去响应的外部进程阻塞截图，也不积压悬停请求。
            if worker.try_send(req).is_ok() {
                if let Ok(Ok(controls)) = tokio::time::timeout(Duration::from_millis(220), rx).await {
                    path = merge(path, controls);
                }
            }
        }
    }
    Some(path.iter().map(|r| [r.left, r.top, r.right, r.bottom]).collect())
}

struct Node {
    element: IUIAutomationElement,
    rect: RECT,
    terminal: bool,
    children: Option<std::ops::Range<usize>>,
}

struct Explorer {
    automation: IUIAutomation2,
    condition: IUIAutomationCondition,
    cache: IUIAutomationCacheRequest,
    key: Option<(u64, isize, RECT)>,
    nodes: Vec<Node>,
}

impl Explorer {
    unsafe fn new() -> windows::core::Result<Self> {
        let automation: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        automation.SetConnectionTimeout(150)?;
        automation.SetTransactionTimeout(150)?;
        let cache = automation.CreateCacheRequest()?;
        for property in [UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_IsOffscreenPropertyId] {
            cache.AddProperty(property)?;
        }
        let condition = automation.ControlViewCondition()?;
        Ok(Self { automation, condition, cache, key: None, nodes: Vec::new() })
    }

    fn clear(&mut self) {
        self.nodes.clear();
        self.key = None;
    }

    // 整批缓存同层边界，移动到相邻按钮时复用，不重复跨进程访问。
    unsafe fn load_children(&mut self, index: usize) -> windows::core::Result<std::ops::Range<usize>> {
        if let Some(children) = &self.nodes[index].children { return Ok(children.clone()); }
        let start = self.nodes.len();
        let list = self.nodes[index].element.FindAllBuildCache(TreeScope_Children, &self.condition, &self.cache)?;
        for i in 0..list.Length()?.min(512) {
            if self.nodes.len() >= 2048 { break; }
            let Ok(element) = list.GetElement(i) else { continue };
            if element.CachedIsOffscreen().unwrap_or_default().as_bool() { continue; }
            let Ok(rect) = element.CachedBoundingRectangle() else { continue };
            // 点击按钮或输入框时选中整个控件，不钻入内部的文字或图标。
            let terminal = element.CachedControlType().is_ok_and(|kind| [
                UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
                UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_MenuItemControlTypeId,
                UIA_RadioButtonControlTypeId, UIA_SliderControlTypeId, UIA_SplitButtonControlTypeId,
                UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_ImageControlTypeId,
            ].contains(&kind));
            self.nodes.push(Node { element, rect, terminal, children: None });
        }
        let children = start..self.nodes.len();
        self.nodes[index].children = Some(children.clone());
        Ok(children)
    }

    unsafe fn walk(&mut self, req: &Request) -> Vec<RECT> {
        let key = (req.revision, req.root, req.bounds);
        if self.key != Some(key) {
            self.clear();
            let Ok(element) = self.automation.ElementFromHandle(HWND(req.root as *mut _)) else { return vec![] };
            self.nodes.push(Node { element, rect: req.bounds, terminal: false, children: None });
            self.key = Some(key);
        }
        let mut path = Vec::new();
        let mut parent = req.bounds;
        let mut index = 0;
        for _ in 0..24 {
            if req.reply.is_closed() || self.nodes[index].terminal { break; }
            let Ok(children) = self.load_children(index) else { break };
            let hit = children.filter_map(|i| {
                clip_candidate(parent, self.nodes[i].rect, req.point).map(|r| (i, r))
            }).min_by_key(|(_, r)| area(r));
            let Some((i, rect)) = hit else { break };
            if rect != parent { path.push(rect); }
            index = i;
            parent = rect;
        }
        path
    }
}

fn worker_loop(rx: mpsc::Receiver<Request>) {
    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() { return; }
        if let Ok(mut explorer) = Explorer::new() {
            loop {
                match rx.recv_timeout(Duration::from_secs(2)) {
                    Ok(req) if !req.reply.is_closed() && super::capture_is_current(req.revision) => {
                        let path = explorer.walk(&req);
                        let _ = req.reply.send(path);
                    }
                    Ok(_) => (),
                    Err(mpsc::RecvTimeoutError::Timeout) => explorer.clear(),
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        }
        CoUninitialize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT { RECT { left, top, right, bottom } }

    #[test]
    fn automation_hits_button_inside_native_host() {
        use windows::core::w;
        use windows::Win32::Foundation::COLORREF;
        use windows::Win32::UI::WindowsAndMessaging::*;
        // 不激活、不接收输入的全透明测试宿主，边界取自系统以兼容不同 DPI。
        unsafe {
            let host = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW,
                w!("STATIC"), w!("Test host"), WS_POPUP, 20, 20, 360, 180, None, None, None, None,
            ).unwrap();
            SetLayeredWindowAttributes(host, COLORREF(0), 0, LWA_ALPHA).unwrap();
            let button = CreateWindowExW(WINDOW_EX_STYLE::default(), w!("BUTTON"), w!("Test"),
                WS_CHILD | WS_VISIBLE, 40, 35, 130, 40, host, None, None, None).unwrap();
            let _ = ShowWindow(host, SW_SHOWNOACTIVATE);
            let mut bounds = RECT::default();
            let mut expected = RECT::default();
            GetWindowRect(host, &mut bounds).unwrap();
            GetWindowRect(button, &mut expected).unwrap();
            let (reply, _rx) = oneshot::channel();
            let req = Request {
                root: host.0 as isize, revision: 1, bounds,
                point: POINT { x: expected.left + 10, y: expected.top + 10 }, reply,
            };
            let worker = std::thread::spawn(move || {
                CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap();
                let path = Explorer::new().unwrap().walk(&req);
                CoUninitialize();
                path
            });
            let start = std::time::Instant::now();
            while !worker.is_finished() && start.elapsed() < Duration::from_secs(4) {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            DestroyWindow(host).unwrap();
            assert!(worker.is_finished(), "UIA probe did not return");
            assert_eq!(worker.join().unwrap().last(), Some(&expected));
        }
    }

    #[test]
    fn keeps_distinct_window_panel_and_button() {
        let root = rect(-800, -80, 500, 640);
        let panel = rect(-800, 20, 100, 220);
        let button = rect(-450, 120, -350, 155);
        let path = merge(vec![root, panel], vec![root, rect(-799, 20, 99, 220), button]);
        assert_eq!(path, vec![root, panel, button]);
        assert_eq!(clip_candidate(panel, rect(-900, 0, 0, 100), POINT { x: -250, y: 85 }),
            Some(rect(-800, 20, 0, 100)));
        assert!(clip_candidate(panel, button, POINT { x: -350, y: 135 }).is_none());
    }
}
