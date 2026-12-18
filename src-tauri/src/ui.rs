use crate::{
    engine::*,
    file::Local,
    managed, pages,
};
use base64::Engine as _;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
use tauri::webview::{DownloadEvent, PermissionKind, PermissionResponse};
use tauri::{
    webview::NewWindowResponse,
    AppHandle, Manager, WebviewWindowBuilder, WindowEvent,
};

pub fn memory_budget() -> u64 {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut mem: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        mem.dwLength = std::mem::size_of_val(&mem) as u32;
        if unsafe { GlobalMemoryStatusEx(&mut mem) } != 0 {
            return (mem.ullAvailPhys / 3).min(isize::MAX as u64);
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = std::fs::read_to_string("/proc/meminfo") {
            if let Some(kb) = text.lines().find_map(|l| {
                l.strip_prefix("MemAvailable:")
                    .and_then(|v| v.split_whitespace().next()?.parse::<u64>().ok())
            }) {
                return kb * 1024 / 3;
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) };
        let size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if pages > 0 && size > 0 {
            return pages as u64 * size as u64 / 6;
        }
    }
    (512 << 20).min(isize::MAX as u64)
}
pub fn paste() -> Result<Value> {
    use image::ImageEncoder;
    let mut clipboard = arboard::Clipboard::new().map_err(err)?;
    if let Ok(image) = clipboard.get_image() {
        if image.width.saturating_mul(image.height) > 16_000_000 {
            return Err("图片超过粘贴范围".into());
        }
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(
                &image.bytes,
                image.width as u32,
                image.height as u32,
                image::ColorType::Rgba8.into(),
            )
            .map_err(err)?;
        if png.len() > 8 << 20 {
            return Err("图片超过粘贴范围".into());
        }
        return Ok(json!({"png":base64::engine::general_purpose::STANDARD.encode(png)}));
    }
    Ok(clipboard
        .get_text()
        .ok()
        .map(|text| json!({"text":text}))
        .unwrap_or(Value::Null))
}

pub fn show(app: &AppHandle, doc: &Arc<Document>) -> Result<()> {
    app.state::<Engine>()
        .docs
        .lock()
        .unwrap()
        .insert(doc.label.clone(), doc.clone());
    show_registered(app, doc)
}
pub fn show_registered(app: &AppHandle, doc: &Arc<Document>) -> Result<()> {
    let e = app.state::<Engine>();
    e.doc(&doc.label)?;
    let hidden = doc.validator.is_some() || doc.convert_pdf;
    let local = !e.managed && !hidden && doc.local.is_some();
    let download_doc = doc.clone();
    let local_clipboard = local && !doc.readonly;
    let mut builder = WebviewWindowBuilder::new(app, &doc.label, pages::host_url("host.html"))
        .title(if doc.local.is_some() {
            &doc.name
        } else {
            "Office 文档"
        })
        .inner_size(1180., 820.)
        .visible(false)
        .focused(!hidden)
        .skip_taskbar(hidden)
        .incognito(true)
        .use_https_scheme(true)
        .devtools(false)
        .browser_accelerator_keys(false)
        .disable_drag_drop_handler()
        .content_protected(!doc.watermark.is_null())
        .on_download(move |view, event| {
            if !local {
                return false;
            }
            if let DownloadEvent::Requested { url, destination, .. } = event {
                if !local_export_url(&url) && url.scheme() != "data" {
                    return false;
                }
                let local_file = download_doc.local.as_ref().unwrap();
                let directory = local_file.lock().unwrap().directory().to_owned();
                let filename = destination.file_name().and_then(|n| n.to_str()).unwrap_or("document");
                let owner = view.window();
                let chosen = rfd::FileDialog::new().set_parent(&owner).set_title("另存为")
                    .set_directory(directory).set_file_name(filename).save_file();
                let Some(path) = chosen else { return false; };
                if let Err(message) = local_file.lock().unwrap().check_copy_target(&path) {
                    rfd::MessageDialog::new().set_parent(&owner).set_title("另存为")
                        .set_description(message).show();
                    return false;
                }
                *destination = path;
            }
            true
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(move |_, kind| {
            if local_clipboard && kind == PermissionKind::ClipboardRead {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Deny
            }
        })
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&title);
        })
        .on_navigation(move |url| {
            let value = url.as_str();
            value == format!("{}/host.html", pages::HOST)
                || value.starts_with(&format!("{}/", pages::SDK))
                || value == "vault-host://localhost/host.html"
                || value.starts_with("vault-sdk://localhost/")
                || (local && (local_export_url(url) || value.starts_with("data:application/pdf")))
                || value == "about:blank"
        });
    if !local {
        // Keep the SDK's own menu, suppress the browser menu (print, save page, copy).
        builder = builder.initialization_script_for_all_frames(
            "window.addEventListener('contextmenu', event => event.preventDefault(), true);"
        );
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        // WebKitGTK registers custom schemes once per Tauri data-directory key.
        let dir = &e.profile;
        let directory = dir.join(&doc.label);
        #[cfg(windows)]
        let directory = if let Some(owner) = doc.validator.as_ref().filter(|_| {
            // A local editor has different network and printing settings. Its
            // validator needs a separate WebView2 process with restricted args.
            e.managed && tauri::webview_version()
                .ok()
                .and_then(|v| v.split('.').next()?.parse::<u32>().ok())
                .is_some_and(|major| major >= 101)
        }) {
            // A fresh private profile keeps the validation model and browser storage
            // isolated while reusing only this document's running WebView2 process.
            builder = builder.profile_identifier(*uuid::Uuid::new_v4().as_bytes());
            dir.join(owner)
        } else {
            directory
        };
        builder = builder.data_directory(directory);
    }
    #[cfg(windows)]
    {
        let mut args=String::from("--disable-features=msEdgeSidebarV2,msWebOOUI,msPdfOOUI --disable-background-networking --disable-sync --disable-component-update --disable-breakpad");
        if !local {
            args.push_str(" --disable-print-preview --no-proxy-server --host-resolver-rules=\"MAP * ~NOTFOUND\"");
        }
        if cfg!(target_pointer_width = "32") {
            args.push_str(" --js-flags=--wasm-max-mem-pages=8192");
        }
        builder = builder.additional_browser_args(&args);
    }
    if let Some(icon) = e.icon.lock().unwrap().as_ref() {
        builder = builder.icon(icon.clone()).map_err(err)?;
    }
    let initial_theme = *e.theme.lock().unwrap();
    if let Some(t) = initial_theme {
        builder = builder.theme(Some(t));
    }
    let trace = std::env::var_os("VAULTOFFICE_TEST_TRACE").is_some();
    if trace {
        eprintln!("creating WebView");
    }
    let win = match builder.build() {
        Ok(w) => w,
        Err(error) => {
            e.docs.lock().unwrap().remove(&doc.label);
            return Err(err(error));
        }
    };
    {
        // A theme broadcast during build can miss this still-unregistered window.
        let current = e.theme.lock().unwrap();
        if *current != initial_theme {
            let _ = win.set_theme(*current);
        }
    }
    if e.doc(&doc.label).is_err() {
        let _ = win.destroy();
        return Err("文档访问已结束".into());
    }
    if trace {
        eprintln!("WebView created");
    }
    let a = app.clone();
    let d = doc.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            if !hidden {
                let app = a.clone();
                let d = d.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = managed::close(&app, vec![d], None, false).await;
                });
            }
        }
        WindowEvent::Focused(f) if !hidden => managed::focus(a.clone(), d.clone(), *f),
        WindowEvent::Destroyed => {
            let e = a.state::<Engine>();
            if e.doc(&d.label).is_ok() {
                e.forget(&a, &d);
                if e.managed && d.validator.is_none() {
                    let _ = e.send(json!({"type":"CLOSED","document":d.id,"reason":"interrupted"}));
                }
                e.exit_if_idle(&a);
            }
        }
        _ => {}
    });
    #[cfg(target_os = "linux")]
    crate::linux::watch_window(&win, doc.clone()).map_err(err)?;
    #[cfg(windows)]
    if e.managed {
        crate::windows::watch(&win, doc.clone())?;
    }
    if !hidden {
        win.show().map_err(err)?;
        win.set_focus().map_err(err)?;
    }
    Ok(())
}
fn local_export_url(url: &tauri::Url) -> bool {
    url.as_str().strip_prefix("blob:").and_then(|s| s.strip_prefix(pages::SDK))
        .is_some_and(|path| path.starts_with('/'))
}
fn new_target(ext: &str, name: &str, caption: &str) -> Result<Option<PathBuf>> {
    let Some(mut path) = rfd::FileDialog::new()
        .set_title(caption)
        .add_filter(ext.to_ascii_uppercase(), &[ext])
        .set_file_name(format!("{name}.{ext}"))
        .save_file()
    else {
        return Ok(None);
    };
    if path.extension().is_none() {
        path.set_extension(ext);
    }
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case(ext))
        || path.exists()
    {
        return Err(format!("请指定一个尚不存在的 .{ext} 文件。"));
    }
    Ok(Some(path))
}

fn open_path(app: &AppHandle, mut path: PathBuf) -> Result<()> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut conversion = None;
    if let Some(target) = match ext.as_str() {
        "dotx" | "doc" | "docm" => Some("docx"),
        "xltx" | "xls" | "xlsb" | "xlsm" => Some("xlsx"),
        "potx" | "ppsx" | "ppt" | "pptm" => Some("pptx"),
        _ => None,
    } {
        let legacy = matches!(ext.as_str(), "doc" | "xls" | "xlsb" | "ppt");
        let remove_macros = matches!(ext.as_str(), "docm" | "xlsm" | "pptm");
        let caption = if remove_macros {
            "保存无宏副本，移除 VBA，依赖宏的功能将失效，原件保持不变"
        } else if legacy {
            "转换为无宏副本，部分格式和控件可能丢失，原件不变"
        } else {
            "创建可编辑副本"
        };
        let stem = path.file_stem().and_then(|n| n.to_str()).unwrap_or("文档");
        let Some(dest) = new_target(target, &format!("{stem} - 副本"), caption)? else {
            return Ok(());
        };
        if legacy {
            conversion = Some(dest);
        } else {
            use std::io::Read;
            let mut bytes = Vec::new();
            std::fs::File::open(&path)
                .map_err(err)?
                .take(memory_budget() + 1)
                .read_to_end(&mut bytes)
                .map_err(err)?;
            let bytes = if remove_macros {
                crate::macro_copy::convert(&bytes, target)?
            } else {
                crate::templates::instantiate(&bytes, target)?
            };
            crate::file::create_new(&dest, &bytes)?;
            path = dest;
        }
    }
    let (mut local, name, mut bytes) = if conversion.is_some() {
        Local::read(&path, conversion)?
    } else {
        Local::open(&path)?
    };
    if !local.readonly && local.conversion.is_none() {
        let (recovery, draft) = crate::recovery::open(&path, &bytes)?;
        local.recovery = recovery;
        if let Some(contents) = draft {
            local.restored = true;
            bytes = contents;
        }
    }
    let meta =
        json!({"id":uid(),"fileName":name,"readonly":local.readonly && local.conversion.is_none()});
    show(
        app,
        &Arc::new(Document::new(&meta, Arc::new(bytes), Some(local), None)),
    )
}

pub fn new_file(app: AppHandle, ext: String, chinese: bool) {
    tauri::async_runtime::spawn_blocking(move || {
        let result: Result<()> = (|| {
            let bytes = crate::templates::blank(&ext, chinese)?;
            if let Some(path) = new_target(&ext, "未命名", "新建文档")? {
                crate::file::create_new(&path, &bytes)?;
                open_path(&app, path)?;
            }
            Ok(())
        })();
        if let Err(message) = result {
            rfd::MessageDialog::new()
                .set_title("VaultOffice")
                .set_description(message)
                .show();
        }
        app.state::<Engine>().exit_if_idle(&app);
    });
}

pub fn open_files(app: AppHandle, files: Vec<PathBuf>) {
    tauri::async_runtime::spawn_blocking(move || {
        let files = if files.is_empty() {
            rfd::FileDialog::new()
                .add_filter(
                    "Office 文档、CSV 和 PDF",
                    &[
                        "docx", "xlsx", "csv", "pptx", "pdf", "doc", "xls", "ppt", "xlsb", "dotx",
                        "xltx", "potx", "ppsx", "docm", "xlsm", "pptm",
                    ],
                )
                .pick_files()
                .unwrap_or_default()
        } else {
            files
        };
        for path in files {
            let result = open_path(&app, path);
            if let Err(message) = result {
                rfd::MessageDialog::new()
                    .set_title("VaultOffice")
                    .set_description(message)
                    .show();
            }
        }
        app.state::<Engine>().exit_if_idle(&app);
    });
}
pub fn show_about(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("about-notices") {
        window.unminimize()?;
        return window.set_focus();
    }
    let builder = WebviewWindowBuilder::new(app, "about-notices", pages::host_url("about.html"))
        .title(format!("关于 VaultOffice {} 与开源许可", env!("CARGO_PKG_VERSION")))
        .use_https_scheme(true)
        .inner_size(760., 600.)
        .incognito(true)
        .devtools(false)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_navigation(|url| url.as_str() == format!("{}/about.html", pages::HOST)
            || url.as_str() == "vault-host://localhost/about.html")
        .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.data_directory(app.state::<Engine>().profile.join("about-notices"));
    builder.build()?;
    Ok(())
}
