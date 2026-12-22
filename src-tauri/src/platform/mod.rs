//! Windows 平台层(Phase 2):全局热键、剪贴板监听/写入、粘贴回注。
//!
//! 设计约束(沿用旧版踩坑注释,不得违背):
//! - 剪贴板读写绝不裸跑在 GUI 主线程(OLE 跨进程调用无超时,会卡死 UI);
//!   写入走专用线程,监听走专用消息窗口线程。
//! - 写入后记录剪贴板序列号,监听端据此跳过自己写的内容(防回环)。
//! - 粘贴回注:写入 → 恢复前台焦点 → SendInput 原子注入;注入前 AllKeysUp
//!   并等待修饰键抬起,避免 Ctrl+V 被游戏/输入法吞键。

pub mod app_icon;
pub mod autostart;
pub mod browsers;
pub mod hotkey;
pub mod monitor;
pub mod paste;
pub mod processes;
pub mod remote_clipboard;
pub mod shell;
pub mod writer;

use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};
use std::os::windows::process::CommandExt;
use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};

static CLIPBOARD_ACCESS: Mutex<()> = Mutex::new(());

/// 同一进程复用 HWND 时，OpenClipboard 不能保证各线程互斥。
/// 先在本进程试锁，确保读写和看门狗各自在原线程完成打开、关闭。
struct ClipboardGuard {
    _lock: MutexGuard<'static, ()>,
}

impl ClipboardGuard {
    fn try_open() -> Option<Self> {
        let lock = match CLIPBOARD_ACCESS.try_lock() {
            Ok(lock) => lock,
            // ACCESS is held only while this process has opened the clipboard.
            // Local contention is not evidence that another process owns it.
            Err(TryLockError::WouldBlock) => return None,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        if unsafe { OpenClipboard(monitor::listener_window()) }.is_err() {
            monitor::note_busy();
            return None;
        }
        Some(Self { _lock: lock })
    }

    pub(super) fn is_held_externally() -> bool {
        let _lock = match CLIPBOARD_ACCESS.try_lock() {
            Ok(lock) => lock,
            Err(TryLockError::WouldBlock) => return false,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        if unsafe { OpenClipboard(monitor::listener_window()) }.is_err() {
            return true;
        }
        let _ = unsafe { CloseClipboard() };
        false
    }
}

impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

/// Run clipboard work in a short-lived process so an unresponsive delayed-rendering
/// owner cannot hold the application's clipboard lock or block its async runtime.
pub(super) fn run_clipboard_child(
    args: &[&str],
    stdin: Option<&[u8]>,
    max_stdout_bytes: u64,
) -> std::io::Result<Vec<u8>> {
    const TIMEOUT: Duration = Duration::from_secs(2);
    let executable = std::env::current_exe()?;
    let mut child = Command::new(executable)
        .args(args)
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()?;

    let stdout = child.stdout.take().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "clipboard helper stdout missing")
    })?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(max_stdout_bytes.saturating_add(1))
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let writer = stdin.map(|payload| {
        let payload = payload.to_vec();
        let mut pipe = child.stdin.take().expect("piped helper stdin");
        std::thread::spawn(move || pipe.write_all(&payload))
    });

    let deadline = Instant::now() + TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(writer) = writer {
                    let _ = writer.join();
                }
                let _ = reader.join();
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "clipboard helper timed out",
                ));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(writer) = writer {
                    let _ = writer.join();
                }
                let _ = reader.join();
                return Err(error);
            }
        }
    };

    if let Some(writer) = writer {
        writer.join().map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::Other, "clipboard helper input panicked")
        })??;
    }
    let output = reader.join().map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::Other, "clipboard helper output panicked")
    })??;
    if !status.success() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            "clipboard helper failed",
        ));
    }
    if output.len() as u64 > max_stdout_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "clipboard helper response too large",
        ));
    }
    Ok(output)
}
