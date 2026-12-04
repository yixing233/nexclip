//! Open web links through the user's Windows default browser association.

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::{
    ShellExecuteExW, SHELLEXECUTEINFOW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

pub fn open_url(text: &str) -> Result<(), String> {
    let url = crate::smart::parse_web_link(text)
        .ok_or_else(|| "链接格式无效".to_string())?;
    let address: Vec<u16> = url.as_str().encode_utf16().chain([0]).collect();

    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return Err(format!("浏览器启动初始化失败: {initialized}"));
        }
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            // Complete shell dispatch before the calling worker leaves its COM apartment.
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: w!("open"),
            lpFile: PCWSTR(address.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        let result = ShellExecuteExW(&mut info)
            .map_err(|error| format!("默认浏览器打开失败: {error}"));
        if initialized.is_ok() {
            CoUninitialize();
        }
        result
    }
}
