#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
mod archive;
mod integrity;
mod engine;
mod file;
#[cfg(target_os = "linux")]
mod linux;
mod macro_copy;
mod managed;
mod office_zip;
mod pages;
mod presentation;
mod presenter;
mod proofing;
mod recovery;
mod sheet_defaults;
mod sheet_tail;
mod templates;
mod ui;
#[cfg(windows)]
mod windows;
mod wire;
mod word;
mod workbook_parts;

use engine::Engine;
use std::{path::PathBuf, sync::atomic::Ordering};
use tauri::{Manager, RunEvent};

#[cfg(target_os = "macos")]
static FINDER_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "macos")]
fn open_initial(app: tauri::AppHandle, files: Vec<PathBuf>) {
    if !files.is_empty() {
        ui::open_files(app, files);
        return;
    }
    // LaunchServices can deliver file URLs just after setup, with no command-line paths.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        if !FINDER_OPEN.load(Ordering::Acquire) {
            ui::open_files(app, Vec::new());
        }
    });
}
#[cfg(not(target_os = "macos"))]
use ui::open_files as open_initial;

fn run() -> Result<(), Box<dyn std::error::Error>> {
    integrity::restrict_dlls()?;
    let mut managed = false;
    let mut files = Vec::new();
    for arg in std::env::args_os().skip(1) {
        if arg == "--managed" {
            managed = true;
        } else if arg.to_string_lossy().starts_with("--user-data-dir=") {
            return Err("不能从命令行指定临时目录".into());
        } else {
            files.push(PathBuf::from(arg));
        }
    }
    if managed && !files.is_empty() {
        return Err("受管模式的命令行只接受 --managed".into());
    }
    let temp_profile;
    let (profile, archive) = if managed {
        integrity::prepare_managed().map_err(|code| {
            let _ = wire::write(&mut std::io::stdout().lock(), &serde_json::json!({"type":"BOOT_FAILED","code":code}), &[]);
            code
        })?
    } else {
        temp_profile = tempfile::Builder::new().prefix("vault-office-").tempdir()?;
        (temp_profile.path().to_owned(), archive::Archive::installed()?)
    };
    let app = tauri::Builder::default()
        .enable_macos_default_menu(false)
        .manage(Engine::new(archive, managed, profile))
        .register_asynchronous_uri_scheme_protocol("vault-host", |ctx, request, response| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_owned();
            tauri::async_runtime::spawn(async move {
                response.respond(pages::serve(app, label, true, request).await);
            });
        })
        .register_asynchronous_uri_scheme_protocol("vault-sdk", |ctx, request, response| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_owned();
            tauri::async_runtime::spawn(async move {
                response.respond(pages::serve(app, label, false, request).await);
            });
        })
        .setup(move |app| {
            if managed {
                #[cfg(target_os = "linux")]
                linux::watch_session(app.handle().clone());
                managed::start(app.handle().clone());
            } else {
                open_initial(app.handle().clone(), files);
            }
            Ok(())
        })
        .build(tauri::generate_context!())?;
    app.run(move |app, event| match event {
        RunEvent::ExitRequested { api, code, .. }
            if code.is_none() && !app.state::<Engine>().ended.load(Ordering::Acquire) =>
        {
            api.prevent_exit();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } if !managed => {
            let files = urls
                .into_iter()
                .filter_map(|u| u.to_file_path().ok())
                .collect::<Vec<_>>();
            if !files.is_empty() {
                FINDER_OPEN.store(true, Ordering::Release);
                ui::open_files(app.clone(), files);
            }
        }
        _ => {}
    });
    Ok(())
}
fn main() {
    if let Err(error) = run() {
        if !std::env::args_os().any(|a| a == "--managed") {
            rfd::MessageDialog::new()
                .set_title("VaultOffice")
                .set_description(error.to_string())
                .show();
        }
        std::process::exit(1);
    }
}
