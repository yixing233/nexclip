fn main() {
    let internal = std::env::var("CARGO_PKG_VERSION").expect("package version");
    // Numeric SemVer build metadata is the fourth Windows/public version segment.
    let public = match internal.split_once('+') {
        Some((base, revision)) if revision.parse::<u16>().is_ok() => format!("{base}.{revision}"),
        _ => internal,
    };
    println!("cargo:rustc-env=NEXCLIP_VERSION={public}");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=src/platform/remote_clipboard.hpp");
    println!("cargo:rerun-if-changed=src/platform/uu_handoff.hpp");
    println!("cargo:rerun-if-changed=src/platform/station_access.hpp");
    println!("cargo:rerun-if-changed=src/platform/remote_clipboard.cpp");
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .flag_if_supported("/utf-8")
        .flag_if_supported("/EHsc")
        .file("src/platform/remote_clipboard.cpp")
        .compile("remote_clipboard");
    tauri_build::build();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Native UI examples need the same Common Controls v6 activation as the app.
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }
}
