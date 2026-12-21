//! Run alone in a dedicated test process. Only opens/closes the clipboard; never writes data.
use super::BUSY;
use crate::platform::writer::{self, WriteOutcome, WritePayload};
use crate::platform::{monitor, ClipboardGuard};
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::System::DataExchange::GetOpenClipboardWindow;

fn payload() -> WritePayload {
    WritePayload::Text {
        text: "contention probe".into(),
        html: None,
    }
}

#[test]
#[ignore = "Run alone in a dedicated process; briefly holds the Windows clipboard lock"]
fn lock_only_clipboard_contention() {
    let (events, received) = mpsc::channel();
    monitor::start(
        move |seq| {
            let _ = events.send(seq);
        },
        |_| {},
    )
    .unwrap();
    let ready_deadline = Instant::now() + Duration::from_secs(2);
    while monitor::listener_window().is_invalid() {
        assert!(Instant::now() < ready_deadline, "listener window startup");
        thread::sleep(Duration::from_millis(10));
    }
    writer::start();

    let guard = ClipboardGuard::try_open().expect("initial clipboard lock");
    let seq = unsafe { GetClipboardSequenceNumber() };
    // Even with the same HWND, another thread must not open/close our live lock.
    thread::spawn(|| assert!(ClipboardGuard::try_open().is_none()))
        .join()
        .unwrap();
    assert_eq!(
        unsafe { GetOpenClipboardWindow() }.unwrap(),
        monitor::listener_window()
    );
    let began = Instant::now();
    assert!(ClipboardGuard::try_open().is_none());
    assert!(began.elapsed() < Duration::from_millis(100));
    drop(guard);
    assert!(ClipboardGuard::try_open().is_some());
    eprintln!("Busy clipboard was rejected immediately and reopened after release");

    // Both caller paths must report Busy while our own lock is held.
    // The local mutex guarantees that this test never reaches EmptyClipboard.
    let guard = ClipboardGuard::try_open().unwrap();
    let began = Instant::now();
    let result = thread::spawn(|| writer::submit_for_paste(payload()))
        .join()
        .unwrap()
        .unwrap();
    assert!(matches!(result, WriteOutcome::Busy(_)));
    assert!(began.elapsed() < Duration::from_millis(1500));
    let error = thread::spawn(|| writer::submit_history(payload(), 3000))
        .join()
        .unwrap()
        .unwrap_err();
    assert!(error.contains("占用"), "{error}");
    assert!(
        !BUSY.load(Ordering::SeqCst),
        "a lock held by NexClip itself is not external clipboard contention"
    );
    let released = Instant::now();
    drop(guard);
    while BUSY.load(Ordering::SeqCst) {
        assert!(
            released.elapsed() < Duration::from_millis(3200),
            "watchdog recovery after release"
        );
        thread::sleep(Duration::from_millis(10));
    }
    eprintln!("Watchdog recovered in {:?}", released.elapsed());
    thread::sleep(Duration::from_millis(200));
    assert_eq!(
        unsafe { GetClipboardSequenceNumber() },
        seq,
        "no late writes after release"
    );
    assert!(
        received.recv_timeout(Duration::from_millis(400)).is_err(),
        "opening/closing must not recapture an unchanged sequence"
    );
}
