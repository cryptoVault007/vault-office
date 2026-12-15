fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/print_pdf.m");
        println!("cargo:rerun-if-changed=src/proofing.m");
        cc::Build::new()
            .file("src/print_pdf.m")
            .file("src/proofing.m")
            .flag("-fobjc-arc")
            .compile("vault_pdf_print");
        println!("cargo:rustc-link-lib=framework=PDFKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").ok().as_deref() == Some("windows") {
        println!("cargo:rustc-link-arg-bins=/DEPENDENTLOADFLAG:0x800");
        // 将 PE 时间戳和调试标识固定到产物内容，便于从随包源码复核未签名的 EXE。
        println!("cargo:rustc-link-arg-bins=/Brepro");
    }
    tauri_build::build()
}
