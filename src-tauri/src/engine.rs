use crate::{
    archive::Archive,
    file::{self, CsvEncoding, Local},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;
use zeroize::Zeroize;

pub type Result<T> = std::result::Result<T, String>;
pub fn uid() -> String {
    Uuid::new_v4().to_string()
}
pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub struct Document {
    pub id: String,
    pub label: String,
    pub key: String,
    pub name: String,
    pub csv_encoding: Option<CsvEncoding>,
    pub readonly: bool,
    pub convert_pdf: bool,
    pub watermark: Value,
    pub local: Option<Mutex<Local>>,
    pub validator: Option<String>,
    pub data: Mutex<Arc<Vec<u8>>>,
    pub state: Mutex<ViewState>,
    pub flush: tokio::sync::Mutex<()>,
}
#[derive(Default)]
pub struct ViewState {
    pub base: String,
    pub generation: u64,
    pub committed: u64,
    pub dirty: bool,
    pub saving: bool,
    pub writing: bool,
    pub open: bool,
    pub uncertain: bool,
    pub frozen: bool,
    pub closing: bool,
    pub allowed: bool,
    pub focus_epoch: u64,
    pub last_activity: u64,
    pub dirty_since: u64,
    pub last_saved_at: u64,
    pub autosave_pending: bool,
    pub autosave_warned: bool,
    pub local_copy: Option<(String, u64)>,
}
impl Document {
    pub fn new(
        meta: &Value,
        data: Arc<Vec<u8>>,
        local: Option<Local>,
        validator: Option<String>,
    ) -> Self {
        let name = meta["fileName"].as_str().unwrap_or("");
        Self {
            id: meta["id"].as_str().unwrap_or("").to_owned(),
            label: format!("doc-{}", uid()),
            key: uid(),
            name: name.to_owned(),
            csv_encoding: (validator.is_none() && file::ext(name) == "csv")
                .then(|| CsvEncoding::detect(&data)),
            readonly: meta["readonly"] == true || validator.is_some(),
            convert_pdf: local.is_none() && validator.is_none() && meta["convertPdf"] == true,
            watermark: meta["watermark"].clone(),
            local: local.map(Mutex::new),
            validator,
            data: Mutex::new(data),
            state: Mutex::new(ViewState {
                base: meta["version"].as_str().unwrap_or("").to_owned(),
                ..Default::default()
            }),
            flush: Default::default(),
        }
    }
    pub fn window(&self, app: &AppHandle) -> Result<WebviewWindow> {
        app.get_webview_window(&self.label)
            .ok_or_else(|| "文档已关闭".into())
    }
    pub fn event(&self, app: &AppHandle, args: Value) -> Result<()> {
        self.window(app)?
            .eval(format!(
                "window.dispatchEvent(new CustomEvent('vault-native',{{detail:{args}}}))"
            ))
            .map_err(err)
    }
}
pub struct Clip {
    pub source: String,
    pub until: u64,
    pub data: Value,
}
pub struct Engine {
    pub archive: Archive,
    pub managed: bool,
    pub profile: PathBuf,
    pub docs: Mutex<HashMap<String, Arc<Document>>>,
    pub replies: Mutex<HashMap<(String, String), oneshot::Sender<Value>>>,
    pub saves: tokio::sync::Mutex<()>,
    pub idle_validator: Mutex<Option<(String, Instant)>>,
    pub writer: Mutex<io::Stdout>,
    pub sequence: AtomicU64,
    pub last_ping: Mutex<Instant>,
    pub ended: AtomicBool,
    pub busy: AtomicBool,
    pub clipboard: Mutex<Option<Clip>>,
    pub clip_epoch: AtomicU64,
    pub theme: Mutex<Option<tauri::Theme>>,
    pub icon: Mutex<Option<tauri::image::Image<'static>>>,
}
impl Engine {
    pub fn new(archive: Archive, managed: bool, profile: PathBuf) -> Self {
        Self {
            archive,
            managed,
            profile,
            docs: Default::default(),
            replies: Default::default(),
            writer: Mutex::new(io::stdout()),
            saves: Default::default(),
            idle_validator: Default::default(),
            sequence: Default::default(),
            last_ping: Mutex::new(Instant::now()),
            ended: Default::default(),
            busy: Default::default(),
            clipboard: Default::default(),
            clip_epoch: Default::default(),
            theme: Default::default(),
            icon: Default::default(),
        }
    }
    pub fn doc(&self, label: &str) -> Result<Arc<Document>> {
        if self.ended.load(Ordering::Acquire) {
            return Err("会话已结束".into());
        }
        self.docs
            .lock()
            .unwrap()
            .get(label)
            .cloned()
            .ok_or_else(|| "窗口已失效".into())
    }
    pub fn find(&self, id: &str) -> Option<Arc<Document>> {
        self.docs
            .lock()
            .unwrap()
            .values()
            .find(|d| d.id == id && d.validator.is_none())
            .cloned()
    }
    pub fn documents(&self) -> Vec<Arc<Document>> {
        self.docs
            .lock()
            .unwrap()
            .values()
            .filter(|d| d.validator.is_none())
            .cloned()
            .collect()
    }
    pub fn send(&self, meta: Value) -> Result<()> {
        self.frame(&meta, &[])
    }
    pub fn frame(&self, meta: &Value, data: &[u8]) -> Result<()> {
        crate::wire::write(&mut *self.writer.lock().unwrap(), meta, data).map_err(err)
    }
    pub fn wait(&self, label: &str, id: &str) -> oneshot::Receiver<Value> {
        let (tx, rx) = oneshot::channel();
        self.replies
            .lock()
            .unwrap()
            .insert((label.into(), id.into()), tx);
        rx
    }
    pub fn reply(&self, label: &str, id: &str, value: Value) {
        if let Some(tx) = self
            .replies
            .lock()
            .unwrap()
            .remove(&(label.into(), id.into()))
        {
            let _ = tx.send(value);
        }
    }
    pub async fn result(
        &self,
        label: &str,
        id: &str,
        rx: oneshot::Receiver<Value>,
        seconds: u64,
    ) -> Result<Value> {
        let value = tokio::time::timeout(Duration::from_secs(seconds), rx).await;
        self.replies
            .lock()
            .unwrap()
            .remove(&(label.into(), id.into()));
        value
            .map_err(|_| "操作未得到确认")?
            .map_err(|_| "文档访问已结束".into())
    }
    pub fn clear_clip(&self) {
        self.clip_epoch.fetch_add(1, Ordering::SeqCst);
        if let Some(mut clip) = self.clipboard.lock().unwrap().take() {
            for key in ["text", "internal"] {
                if let Value::String(text) = &mut clip.data[key] {
                    text.zeroize();
                }
            }
        }
        for doc in self.documents() {
            doc.state.lock().unwrap().local_copy = None;
        }
    }
    pub fn forget(&self, app: &AppHandle, doc: &Document) {
        crate::presenter::stop(app, doc);
        let children: Vec<_> = {
            let mut docs = self.docs.lock().unwrap();
            docs.remove(&doc.label);
            docs.values()
                .filter(|d| d.validator.as_deref() == Some(&doc.label))
                .cloned()
                .collect()
        };
        for d in children {
            self.forget(app, &d);
        }
        if self.managed {
            let mut data = doc.data.lock().unwrap();
            if let Some(bytes) = Arc::get_mut(&mut data) {
                bytes.zeroize();
            }
        }
        self.idle_validator
            .lock()
            .unwrap()
            .take_if(|(label, _)| label == &doc.label);
        // The initial reopen waits on the parent, before the validator can send "opened".
        if let Some(owner) = &doc.validator {
            self.reply(owner, &doc.label, json!(false));
        }
        self.replies
            .lock()
            .unwrap()
            .retain(|(label, _), _| label != &doc.label);
        if let Ok(win) = doc.window(app) {
            let _ = win.hide();
            let _ = win.destroy();
        }
    }
    pub fn exit_if_idle(&self, app: &AppHandle) {
        if self.docs.lock().unwrap().is_empty()
            && !self.busy.load(Ordering::SeqCst)
            && !self
                .clipboard
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|c| c.until > now())
        {
            self.ended.store(true, Ordering::Release);
            app.exit(0);
        }
    }
    pub fn end(&self, app: &AppHandle) {
        if self.ended.swap(true, Ordering::SeqCst) {
            return;
        }
        self.clear_clip();
        for d in self.documents() {
            self.forget(app, &d);
        }
        app.exit(0);
    }
    pub fn state_event(&self, app: &AppHandle, doc: &Document) -> Result<()> {
        let focused = doc.window(app)?.is_focused().unwrap_or(false);
        let s = doc.state.lock().unwrap();
        self.send(json!({"type":"STATE","document":doc.id,"dirty":s.dirty,"saving":s.saving,"generation":s.generation,"focused":focused}))
    }
}
