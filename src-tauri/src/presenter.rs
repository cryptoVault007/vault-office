//! Only rendered slide pixels cross into this view. It is deliberately not a
//! document window and has no SDK, document session, IPC key or file commands.
use crate::{
    engine::{err, uid, Document, Engine, Result},
    file, pages,
};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    http::{Request, Response},
    webview::{NewWindowResponse, PageLoadEvent, PermissionResponse},
    AppHandle, Manager, Monitor, PhysicalPosition, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const SCREEN: &str = "/audience.html";
const IMAGE: &str = "/slide.jpg";
const CLOSED: &str = "放映屏幕已关闭。";
const REFRESH: &str =
    "if(document.images[0])document.images[0].src='/slide.jpg?'+performance.now()";
struct Session {
    owner: String,
    label: String,
    jpeg: Vec<u8>,
    ready: bool,
    last: Instant,
}
impl Session {
    fn frame(&mut self, bytes: &[u8]) -> Result<bool> {
        if bytes.len() > (8 << 20)
            || !bytes.starts_with(&[255, 216, 255])
            || !bytes.ends_with(&[255, 217])
        {
            return Err("无效的放映画面".into());
        }
        self.last = Instant::now();
        if self.jpeg == bytes {
            return Ok(false);
        }
        self.jpeg.clear();
        self.jpeg.extend_from_slice(bytes);
        Ok(self.ready)
    }
}
static ACTIVE: Mutex<Option<Session>> = Mutex::new(None);

fn eligible(engine: &Engine, doc: &Document) -> bool {
    !engine.managed
        && doc.local.is_some()
        && doc.validator.is_none()
        && doc.watermark.is_null()
        && file::ext(&doc.name) == "pptx"
}

// Mirrored displays with the same physical origin are not an extended desktop.
fn screen(m: &Monitor) -> (i32, i32) {
    (m.position().x, m.position().y)
}
fn secondary<T>(
    current: (i32, i32),
    monitors: impl IntoIterator<Item = T>,
    coords: impl Fn(&T) -> (i32, i32),
) -> Option<T> {
    monitors.into_iter().find(|m| coords(m) != current)
}

pub fn page(app: &AppHandle, label: &str, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() != "GET" || req.headers().contains_key("service-worker") {
        return pages::failure(403, "");
    }
    let state = ACTIVE.lock().unwrap();
    let Some(active) = state.as_ref().filter(|s| s.label == label) else {
        return pages::failure(403, "");
    };
    let owner = active.owner.clone();
    let (mime, body) = match req.uri().path() {
        SCREEN => (
            "text/html; charset=utf-8",
            br#"<!doctype html><meta charset=utf-8>
<title>VaultOffice</title><style>body{margin:0;background:black;overflow:hidden;cursor:none}
img{display:block;width:100vw;height:100vh;object-fit:contain;pointer-events:none}</style>
<img alt="" draggable="false">"#
                .to_vec(),
        ),
        IMAGE if !active.jpeg.is_empty() => ("image/jpeg", active.jpeg.clone()),
        _ => return pages::failure(404, ""),
    };
    drop(state);
    let engine = app.state::<Engine>();
    if !engine.doc(&owner).is_ok_and(|doc| eligible(&engine, &doc)) {
        return pages::failure(403, "");
    }
    Response::builder()
        .header("Cache-Control","no-store")
        .header("Content-Type",mime)
        .header("X-Content-Type-Options","nosniff")
        .header("Content-Security-Policy","default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
        .body(body).unwrap()
}

fn close(app: &AppHandle, label: &str) {
    ACTIVE.lock().unwrap().take_if(|s| s.label == label);
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.hide();
        let _ = window.destroy();
    }
}
pub fn stop(app: &AppHandle, doc: &Document) {
    let active = ACTIVE.lock().unwrap().take_if(|s| s.owner == doc.label);
    if let Some(active) = active {
        close(app, &active.label);
    }
}

fn create(app: &AppHandle, owner: &WebviewWindow, label: &str, monitor: &Monitor) -> Result<()> {
    let builder = WebviewWindowBuilder::new(app, label, pages::host_url(&SCREEN[1..]))
        .title("VaultOffice")
        .visible(false)
        .focused(false)
        .focusable(false)
        .decorations(false)
        .skip_taskbar(true)
        .incognito(true)
        .use_https_scheme(true)
        .devtools(false)
        .browser_accelerator_keys(false)
        .disable_drag_drop_handler()
        .on_navigation(|url| {
            url.as_str() == format!("{}{SCREEN}", pages::HOST)
                || url.as_str() == "vault-host://localhost/audience.html"
        })
        .on_page_load(|window, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let refresh = {
                let mut state = ACTIVE.lock().unwrap();
                let Some(s) = state.as_mut().filter(|s| s.label == window.label()) else {
                    return;
                };
                s.ready = true;
                !s.jpeg.is_empty()
            };
            if refresh {
                let _ = window.eval(REFRESH);
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .initialization_script("addEventListener('contextmenu', e=>e.preventDefault());");
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.data_directory(app.state::<Engine>().profile.join(label));
    #[cfg(windows)]
    let builder = builder.additional_browser_args("--disable-features=msEdgeSidebarV2,msWebOOUI,msPdfOOUI --disable-background-networking --disable-sync --disable-component-update --disable-breakpad --disable-print-preview --no-proxy-server --host-resolver-rules=\"MAP * ~NOTFOUND\"");
    let window = builder.build().map_err(err)?;
    let id = label.to_owned();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            ACTIVE.lock().unwrap().take_if(|s| s.label == id);
        }
    });
    let pos = monitor.position();
    let size = monitor.size();
    window.set_position(*pos).map_err(err)?;
    window.set_size(*size).map_err(err)?;
    window
        .set_fullscreen_on_monitor(PhysicalPosition::new(
            f64::from(pos.x) + f64::from(size.width) / 2.,
            f64::from(pos.y) + f64::from(size.height) / 2.,
        ))
        .map_err(err)?;
    if app.state::<Engine>().doc(owner.label()).is_err()
        || !ACTIVE
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|s| s.label == label)
    {
        return Err(CLOSED.into());
    }
    window.show().map_err(err)?;
    let _ = owner.set_focus();

    // A crashed or reloaded WebView may never send the normal end message.
    let (app, label, owner) = (app.clone(), label.to_owned(), owner.label().to_owned());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let stale = {
                let active = ACTIVE.lock().unwrap();
                let Some(s) = active.as_ref().filter(|s| s.label == label) else {
                    break;
                };
                s.last.elapsed() > Duration::from_secs(10)
            };
            let position = |id: &str| {
                app.get_webview_window(id)?
                    .current_monitor()
                    .ok()?
                    .map(|m| screen(&m))
            };
            if stale || !matches!((position(&owner),position(&label)),(Some(a),Some(b)) if a != b) {
                close(&app, &label);
                break;
            }
        }
    });
    Ok(())
}

fn start(app: &AppHandle, doc: &Document) -> Result<bool> {
    let owner = doc.window(app)?;
    let Some(current) = owner.current_monitor().map_err(err)? else {
        return Ok(false);
    };
    let Some(target) = secondary(
        screen(&current),
        owner.available_monitors().map_err(err)?,
        screen,
    ) else {
        return Ok(false);
    };
    let label = format!("audience-{}", uid());
    {
        let mut state = ACTIVE.lock().unwrap();
        if state.is_some() {
            return Ok(false);
        }
        *state = Some(Session {
            owner: doc.label.clone(),
            label: label.clone(),
            jpeg: vec![],
            ready: false,
            last: Instant::now(),
        });
    }
    if let Err(error) = create(app, &owner, &label, &target) {
        close(app, &label);
        return Err(error);
    }
    Ok(true)
}

pub fn handle(app: &AppHandle, doc: &Document, req: &Request<Vec<u8>>) -> Result<Vec<u8>> {
    let engine = app.state::<Engine>();
    if !eligible(&engine, doc) {
        return Err(CLOSED.into());
    }
    match req.uri().query() {
        Some("start") => return Ok(start(app, doc)?.to_string().into_bytes()),
        Some("stop") => stop(app, doc),
        Some("frame") => {
            let label = {
                let mut state = ACTIVE.lock().unwrap();
                let session = state
                    .as_mut()
                    .filter(|s| s.owner == doc.label)
                    .ok_or(CLOSED)?;
                if !session.frame(req.body())? {
                    return Ok(b"true".to_vec());
                }
                session.label.clone()
            };
            let window = app.get_webview_window(&label).ok_or(CLOSED)?;
            window.eval(REFRESH).map_err(err)?;
        }
        _ => return Err("无效的放映操作".into()),
    }
    Ok(b"true".to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn choose_only_a_distinct_physical_screen() {
        assert_eq!(secondary((0, 0), [(0, 0), (0, 0)], |m| *m), None);
        assert_eq!(
            secondary((0, 0), [(0, 0), (-1920, 0)], |m| *m),
            Some((-1920, 0))
        );
        assert_eq!(
            secondary((1920, 0), [(0, 0), (1920, 0)], |m| *m),
            Some((0, 0))
        );
    }
    #[test]
    fn frames_are_bounded_queued_during_load_and_deduplicated() {
        let mut s = Session {
            owner: "doc".into(),
            label: "audience".into(),
            jpeg: vec![],
            ready: false,
            last: Instant::now(),
        };
        let frame = [255, 216, 255, 1, 255, 217];
        assert!(!s.frame(&frame).unwrap());
        assert_eq!(s.jpeg, frame);
        s.ready = true;
        assert!(!s.frame(&frame).unwrap());
        assert!(s.frame(&[255, 216, 255, 2, 255, 217]).unwrap());
        assert!(s.frame(b"<html>").is_err());
        let mut large = vec![0; (8 << 20) + 1];
        large[..3].copy_from_slice(&frame[..3]);
        large[(8 << 20) - 1..].copy_from_slice(&frame[4..]);
        assert!(s.frame(&large).is_err());
    }
}
