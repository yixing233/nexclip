use std::cell::{Cell, RefCell};

use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetForegroundWindow, GetWindowThreadProcessId, PostMessageW, SetWindowsHookExW,
    UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, LLKHF_INJECTED, WH_KEYBOARD_LL, WM_KEYDOWN,
    WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use super::{spec_id, HotkeySpec, Ordering, HOTKEY_HWND, PAUSED, WM_APP_CAPTURE};

thread_local! {
    static HOOK: Cell<Option<(HHOOK, u32)>> = const { Cell::new(None) };
    static KEYS: RefCell<Vec<HotkeySpec>> = const { RefCell::new(Vec::new()) };
    static HELD: [Cell<bool>; 256] = const { [const { Cell::new(false) }; 256] };
}

pub(super) unsafe fn configure(specs: &[HotkeySpec], missing: &[HotkeySpec]) {
    if PAUSED.load(Ordering::Relaxed) || HOTKEY_HWND.get().is_none() {
        return;
    }
    let keys: Vec<_> = specs
        .iter()
        .filter(|spec| spec.action.is_capture() && !missing.contains(spec))
        .cloned()
        .collect();
    if keys.is_empty() {
        disable();
        return;
    }
    KEYS.replace(keys);
    refresh();
}

pub(super) unsafe fn disable() {
    KEYS.with_borrow_mut(Vec::clear);
    if let Some((hook, _)) = HOOK.take() {
        let _ = UnhookWindowsHookEx(hook);
    }
    HELD.with(|keys| keys.iter().for_each(|key| key.set(false)));
}

pub(super) unsafe fn refresh() {
    if KEYS.with_borrow(Vec::is_empty) {
        return;
    }
    let mut pid = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
    if HOOK.get().is_some_and(|(_, current)| current == pid) {
        return;
    }
    let module = GetModuleHandleW(None).unwrap_or_default();
    match SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0) {
        Ok(hook) => {
            if let Some((previous, _)) = HOOK.replace(Some((hook, pid))) {
                let _ = UnhookWindowsHookEx(previous);
            }
        }
        Err(error) => log::warn!("截图快捷键优先监听不可用，保留系统热键: {error}"),
    }
}

unsafe fn modifiers() -> u32 {
    let down = |key: VIRTUAL_KEY| GetAsyncKeyState(key.0.into()) < 0;
    u32::from(down(VK_MENU))
        | (u32::from(down(VK_CONTROL)) << 1)
        | (u32::from(down(VK_SHIFT)) << 2)
        | (u32::from(down(VK_LWIN) || down(VK_RWIN)) << 3)
}

fn handle_key(
    vk: u32,
    pressed: bool,
    get_modifiers: impl FnOnce() -> u32,
    post: impl FnOnce(&HotkeySpec) -> bool,
) -> bool {
    HELD.with(|keys| {
        let Some(held) = keys.get(vk as usize) else {
            return false;
        };
        if held.get() {
            held.set(pressed);
            return true;
        }
        if !pressed {
            return false;
        }
        KEYS.with_borrow(|specs| {
            let mut candidates = specs.iter().filter(|spec| spec.vk == vk).peekable();
            if candidates.peek().is_none() {
                return false;
            }
            let mask = get_modifiers();
            let consumed = candidates
                .find(|spec| spec.modifiers == mask)
                .is_some_and(post);
            held.set(consumed);
            consumed
        })
    })
}

unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let message = wparam.0 as u32;
    if code == 0 && matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN | WM_KEYUP | WM_SYSKEYUP) {
        let event = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        let pressed = matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN);
        if !event.flags.contains(LLKHF_INJECTED)
            && handle_key(
                event.vkCode,
                pressed,
                || modifiers(),
                |spec| {
                    let Some(&hwnd) = HOTKEY_HWND.get() else {
                        return false;
                    };
                    PostMessageW(
                        HWND(hwnd as *mut _),
                        WM_APP_CAPTURE,
                        WPARAM(spec_id(spec) as usize),
                        LPARAM(((spec.vk << 16) | spec.modifiers) as isize),
                    )
                    .is_ok()
                },
            )
        {
            return LRESULT(1);
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::hotkey::HotkeyAction;

    fn f7(modifiers: u32, action: HotkeyAction) -> HotkeySpec {
        HotkeySpec {
            vk: 0x76,
            modifiers,
            action,
        }
    }

    #[test]
    fn f7_requires_exact_modifiers_and_one_release_per_press() {
        KEYS.replace(vec![
            f7(0, HotkeyAction::Screenshot),
            f7(2, HotkeyAction::ScreenshotWindow),
        ]);
        let mut fired = Vec::new();
        for (pressed, mask, consumed) in [
            (true, 4, false),
            (false, 4, false),
            (true, 0, true),
            (true, 0, true),
            (true, 2, true),
            (false, 2, true),
            (true, 2, true),
            (false, 0, true),
            (false, 0, false),
        ] {
            assert_eq!(
                handle_key(
                    0x76,
                    pressed,
                    || mask,
                    |spec| {
                        fired.push(spec.action);
                        true
                    }
                ),
                consumed
            );
        }
        assert_eq!(
            fired,
            [HotkeyAction::Screenshot, HotkeyAction::ScreenshotWindow]
        );
        unsafe { disable() };
        assert!(!handle_key(
            0x76,
            true,
            || unreachable!(),
            |_| unreachable!()
        ));
    }

    #[test]
    fn unrelated_keys_and_failed_delivery_pass_through() {
        KEYS.replace(vec![f7(0, HotkeyAction::Screenshot)]);
        assert!(!handle_key(
            0x75,
            true,
            || unreachable!(),
            |_| unreachable!()
        ));
        assert!(!handle_key(0x76, true, || 0, |_| false));
        assert!(!handle_key(
            0x76,
            false,
            || unreachable!(),
            |_| unreachable!()
        ));
        unsafe { disable() };
    }

    #[test]
    fn disabling_capture_removes_only_the_three_capture_bindings() {
        let mut settings = crate::settings::Settings::default();
        settings.hotkey_screenshot = "F7".into();
        let all = crate::build_hotkey_specs(&settings);
        assert!(all.contains(&f7(0, HotkeyAction::Screenshot)));
        settings.screenshot_enabled = false;
        let remaining = crate::build_hotkey_specs(&settings);
        assert_eq!(remaining.len() + 3, all.len());
        assert!(remaining.iter().all(|spec| !spec.action.is_capture()));
    }
}
