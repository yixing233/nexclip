fn main() {
    let internal = std::env::var("CARGO_PKG_VERSION").expect("package version");
    // Numeric SemVer build metadata is the fourth Windows/public version segment.
    let public = match internal.split_once('+') {
        Some((base, revision)) if revision.parse::<u16>().is_ok() => format!("{base}.{revision}"),
        _ => internal,
    };
    println!("cargo:rustc-env=NEXCLIP_VERSION={public}");
    tauri_build::build();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Native UI examples need the same Common Controls v6 activation as the app.
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    }
}
