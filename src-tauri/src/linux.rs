use crate::engine::{Document, Engine};
use serde_json::json;
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewWindow};
use webkit2gtk::{SecurityManagerExt, WebContextExt, WebViewExt};
use zbus::{
    blocking::{Connection, MessageIterator, Proxy},
    message::Type,
    zvariant::OwnedObjectPath,
    MatchRule,
};

pub fn watch_window(window: &WebviewWindow, doc: Arc<Document>) -> tauri::Result<()> {
    let app = window.app_handle().clone();
    window.with_webview(move |platform| {
        let view = platform.inner();
        if doc.local.is_none() || doc.validator.is_some() {
            // Returning true handles the WebKit print request before its default dialog.
            view.connect_print(|_, _| true);
        }
        if let Some(policy) = view.context().and_then(|ctx| ctx.security_manager()) {
            for scheme in ["vault-host", "vault-sdk"] {
                policy.register_uri_scheme_as_cors_enabled(scheme);
            }
        }
        view.connect_web_process_terminated(move |_, _| {
            let app = app.clone();
            let doc = doc.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let engine = app.state::<Engine>();
                if engine.doc(&doc.label).is_err() {
                    return;
                }
                if let Some(owner) = &doc.validator {
                    engine.reply(owner, &doc.label, json!(false));
                } else if engine.managed {
                    let opened = doc.state.lock().unwrap().open;
                    let _ = engine.send(if opened {
                        json!({"type":"CLOSED","document":doc.id,"reason":"interrupted"})
                    } else {
                        json!({"type":"OPEN_FAILED","id":doc.id,"code":"OPEN_FAILED"})
                    });
                }
                engine.forget(&app, &doc);
                engine.exit_if_idle(&app);
            });
        });
    })
}

fn login_lock() -> zbus::Result<()> {
    let bus = Connection::system()?;
    let name = "org.freedesktop.login1";
    let manager = Proxy::new(
        &bus,
        name,
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
    )?;
    let path: OwnedObjectPath = manager.call("GetSessionByPID", &std::process::id())?;
    let session = Proxy::new(&bus, name, path.as_str(), "org.freedesktop.login1.Session")?;
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .sender(name)?
        .path(path.as_str())?
        .build();
    let events = MessageIterator::for_match_rule(rule, &bus, Some(32))?;
    if session.get_property::<bool>("LockedHint")? {
        return Ok(());
    }
    for item in events {
        let message = item?;
        let header = message.header();
        let member = header.member().map(|m| m.as_str());
        if member == Some("Lock")
            || member == Some("PropertiesChanged") && session.get_property::<bool>("LockedHint")?
        {
            break;
        }
    }
    Ok(())
}

fn desktop_lock() -> zbus::Result<()> {
    let bus = Connection::session()?;
    let saver = Proxy::new(
        &bus,
        "org.freedesktop.ScreenSaver",
        "/org/freedesktop/ScreenSaver",
        "org.freedesktop.ScreenSaver",
    )?;
    let events = saver.receive_signal("ActiveChanged")?;
    for signal in events {
        if signal.body().deserialize::<bool>()? {
            break;
        }
    }
    Ok(())
}

pub fn watch_session(app: AppHandle) {
    std::thread::spawn(move || {
        if login_lock().or_else(|_| desktop_lock()).is_ok() {
            app.state::<Engine>().end(&app);
        }
    });
}
