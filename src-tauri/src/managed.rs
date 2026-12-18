use crate::{engine::*, file, ui, wire};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::BufReader,
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

const CAPS: [&str; 9] = [
    "chunk",
    "save",
    "readonly-pdf",
    "freeze",
    "focus",
    "revoke",
    "activity",
    "private-clipboard",
    "save-receipts",
];

async fn validate_export(app: &AppHandle, doc: &Arc<Document>, bytes: &Arc<Vec<u8>>) -> Result<()> {
    let e = app.state::<Engine>();
    // Warm validation feeds OOXML directly to x2t. CSV must reopen as text.
    let csv = doc.csv_encoding.is_some();
    let idle = if csv {
        None
    } else {
        e.idle_validator.lock().unwrap().take()
    };
    let mut reusable = idle.and_then(|(label, expires)| {
        let win = e.doc(&label).ok()?;
        if win.validator.as_ref() == Some(&doc.label) && expires > Instant::now() {
            Some((win, expires))
        } else {
            e.forget(app, &win);
            None
        }
    });
    let (validator, expires, warm) = loop {
        let warm = reusable.is_some();
        let (validator, expires) = reusable.take().unwrap_or_else(|| {
            (
                Arc::new(Document::new(
                    &json!({"id":uid(),"fileName":doc.name,"readonly":true}),
                    bytes.clone(),
                    None,
                    Some(doc.label.clone()),
                )),
                Instant::now() + Duration::from_secs(60),
            )
        });
        let (label, ticket) = if warm {
            *validator.data.lock().unwrap() = bytes.clone();
            (validator.label.clone(), uid())
        } else {
            let mut docs = e.docs.lock().unwrap();
            if !docs.contains_key(&doc.label) {
                return Err("文档访问已结束".into());
            }
            docs.insert(validator.label.clone(), validator.clone());
            (doc.label.clone(), validator.label.clone())
        };
        let ready = e.wait(&label, &ticket);
        let start = if warm {
            validator.event(app, json!(["validate", ticket]))
        } else {
            ui::show_registered(app, &validator)
        };
        let result = match start {
            Ok(()) => e.result(&label, &ticket, ready, 90).await,
            Err(error) => {
                e.reply(&label, &ticket, json!(false));
                Err(error)
            }
        };
        if !matches!(result, Ok(Value::Bool(true))) {
            e.forget(app, &validator);
            if warm {
                e.doc(&doc.label)?;
                continue; // A fresh independent editor must still reopen these same bytes.
            }
            if let Value::String(reason) = result? {
                if !reason.is_empty() {
                    return Err(format!("导出文件未能独立重新打开。{reason}"));
                }
            }
            return Err("导出文件未能独立重新打开".into());
        }
        break (validator, expires, warm);
    };
    e.doc(&doc.label)?;
    if csv {
        e.forget(app, &validator);
        return Ok(());
    }
    *validator.data.lock().unwrap() = Arc::new(Vec::new());
    let previous = e
        .idle_validator
        .lock()
        .unwrap()
        .replace((validator.label.clone(), expires));
    if let Some(win) = previous.and_then(|(label, _)| e.doc(&label).ok()) {
        e.forget(app, &win);
    }
    // Only one idle validator across all documents. Never extend its original lifetime.
    if !warm {
        let app = app.clone();
        let label = validator.label.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep_until(expires.into()).await;
            let e = app.state::<Engine>();
            let idle = e
                .idle_validator
                .lock()
                .unwrap()
                .take_if(|(id, _)| id == &label);
            if let Some(win) = idle.and_then(|(label, _)| e.doc(&label).ok()) {
                e.forget(&app, &win);
            }
        });
    }
    if expires <= Instant::now() {
        e.forget(app, &validator);
    }
    Ok(())
}

pub async fn checked_export(
    app: &AppHandle,
    doc: &Arc<Document>,
    bytes: Vec<u8>,
) -> Result<Arc<Vec<u8>>> {
    let bytes = Arc::new(match &doc.csv_encoding {
        Some(encoding) => encoding.encode(bytes)?,
        None => bytes,
    });
    if bytes.is_empty() && file::ext(&doc.name) != "csv" {
        return Err("导出结果为空，已取消保存".into());
    }
    file::validate(&bytes, &doc.name)?;
    if !bytes.is_empty() {
        validate_export(app, doc, &bytes).await?;
    }
    Ok(bytes)
}

fn check_receipt(header: &Value, reply: &Value) -> Result<()> {
    if reply["id"] == header["id"] && reply["document"] == header["document"] {
        match reply["type"].as_str() {
            Some("COMMITTED")
                if reply["generation"] == header["generation"]
                    && wire::id(&reply["version"]).is_ok() => return Ok(()),
            Some("REJECTED") if wire::id(&reply["code"]).is_ok() => return Ok(()),
            _ => {}
        }
    }
    Err("保存回执不一致".into())
}

#[test]
fn public_save_receipts_match_the_sent_request() {
    let fixtures = wire::samples();
    let sample = |name: &str| {
        fixtures["valid"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == name)
            .unwrap()["meta"]
            .clone()
    };
    let save = sample("empty-save");
    let committed = sample("committed");
    let rejected = sample("rejected");
    check_receipt(&save, &committed).unwrap();
    check_receipt(&save, &rejected).unwrap();
    for key in ["id", "document", "generation", "version"] {
        let mut wrong = committed.clone();
        wrong[key] = Value::Null;
        assert!(check_receipt(&save, &wrong).is_err());
    }
    let mut ambiguous = rejected;
    ambiguous["code"] = Value::Null;
    assert!(check_receipt(&save, &ambiguous).is_err());
}

fn transmit(e: &Engine, doc: &Document, header: &Value, bytes: &[u8]) -> Result<()> {
    e.doc(&doc.label)?;
    e.send(header.clone())?;
    let id = &header["id"];
    for (i, chunk) in bytes.chunks(wire::CHUNK).enumerate() {
        e.doc(&doc.label)?;
        e.frame(&json!({"type":"CHUNK","id":id,"offset":i*wire::CHUNK}), chunk)?;
    }
    e.doc(&doc.label)?;
    e.send(json!({"type":"END","id":id}))
}

pub fn pdf_result(e: &Engine, doc: &Document, bytes: Vec<u8>) -> Result<()> {
    let bytes = Zeroizing::new(bytes);
    if !e.managed || !doc.convert_pdf || !doc.readonly || bytes.len() as u64 > ui::memory_budget() {
        return Err("PDF 转换请求无效或内存不足".into());
    }
    file::validate(&bytes, "result.pdf")?;
    {
        let mut state = doc.state.lock().unwrap();
        if state.writing {
            return Err("PDF 已提交".into());
        }
        state.writing = true;
    }
    let header = json!({"type":"PDF_RESULT","id":doc.id,"length":bytes.len(),"sha256":file::digest(&bytes)});
    transmit(e, doc, &header, &bytes)
}

pub async fn save(
    app: &AppHandle,
    doc: &Arc<Document>,
    bytes: Vec<u8>,
    generation: u64,
) -> Result<()> {
    let e = app.state::<Engine>();
    let bytes = checked_export(app, doc, bytes).await?;
    e.doc(&doc.label)?;
    if let Some(local) = &doc.local {
        let mut local = local.lock().unwrap();
        local.save(&bytes)?;
        local.restored = false;
        if let Some(rec) = local.recovery.as_mut() {
            if rec.saved(&bytes).is_err() {
                local.recovery = None;
                let _ = doc.event(app, json!(["recovery-failed"]));
            }
        }
    } else {
        let _serial = e.saves.lock().await;
        let (base, generation) = {
            let s = doc.state.lock().unwrap();
            (s.base.clone(), generation.max(s.committed + 1))
        };
        let id = format!("s{}", e.sequence.fetch_add(1, Ordering::SeqCst) + 1);
        let header = json!({"type":"SAVE","id":id,"document":doc.id,"base":base,"generation":generation,"length":bytes.len(),"sha256":file::digest(&bytes)});
        let receipt = e.wait(&doc.label, &id);
        // One retry, with the identical payload and request id. Both attempts share a receipt.
        let commit: Result<Value> = async {
            transmit(&e, doc, &header, &bytes)?;
            let mut receipt = receipt;
            let answer = match tokio::time::timeout(Duration::from_secs(5), &mut receipt).await {
                Ok(answer) => answer.map_err(|_| "保存已中断")?,
                Err(_) => {
                    transmit(&e, doc, &header, &bytes)?;
                    e.result(&doc.label, &id, receipt, 22).await?
                }
            };
            check_receipt(&header, &answer)?;
            Ok(answer)
        }
        .await;
        e.replies.lock().unwrap().remove(&(doc.label.clone(), id));
        let mut s = doc.state.lock().unwrap();
        let reply = match commit {
            Ok(reply) => reply,
            Err(error) => {
                s.uncertain = true;
                return Err(error);
            }
        };
        if reply["type"] == "REJECTED" {
            s.uncertain = reply["code"] == "UNCONFIRMED";
            return Err("写入被拒绝，请核对容器中的版本".into());
        }
        s.base = reply["version"].as_str().unwrap().into();
        s.committed = generation;
        s.last_saved_at = crate::engine::now();
        s.dirty_since = 0;
        s.autosave_warned = false;
    }
    *doc.data.lock().unwrap() = bytes;
    Ok(())
}

const AUTOSAVE_IDLE_MS: u64 = 30_000;
const AUTOSAVE_MAX_MS: u64 = 5 * 60_000;

fn autosave_delay(s: &ViewState, now: u64) -> Option<u64> {
    if !s.open || !s.dirty || s.uncertain {
        return None;
    }
    if s.saving || s.writing || s.frozen || s.closing {
        return Some(1000);
    }
    let since = s.last_saved_at.max(s.dirty_since);
    let idle_at = s.last_activity.max(since).saturating_add(AUTOSAVE_IDLE_MS);
    let next = idle_at.min(since.saturating_add(AUTOSAVE_MAX_MS));
    Some(next.saturating_sub(now))
}

// A slow export in another window must not postpone this document's deadline.
pub fn schedule_autosave(app: &AppHandle, doc: &Arc<Document>) {
    if doc.readonly || doc.local.is_some() || file::ext(&doc.name) == "pdf" {
        return;
    }
    {
        let mut s = doc.state.lock().unwrap();
        if s.autosave_pending || !s.open || !s.dirty || s.uncertain {
            return;
        }
        s.autosave_pending = true;
    }
    let app = app.clone();
    let weak = Arc::downgrade(doc);
    tauri::async_runtime::spawn(async move {
        loop {
            let Some(doc) = weak.upgrade() else { return };
            let engine = app.state::<Engine>();
            if engine.ended.load(Ordering::SeqCst) || engine.doc(&doc.label).is_err() {
                return;
            }
            let delay = {
                let mut s = doc.state.lock().unwrap();
                let Some(delay) = autosave_delay(&s, now()) else {
                    s.autosave_pending = false;
                    return;
                };
                delay
            };
            if delay > 0 || engine.busy.load(Ordering::SeqCst) {
                drop(doc);
                tokio::time::sleep(Duration::from_millis(if delay == 0 { 1000 } else { delay })).await;
                continue;
            }
            let Ok(guard) = doc.flush.try_lock() else {
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            };
            let committed = {
                let s = doc.state.lock().unwrap();
                if autosave_delay(&s, now()) != Some(0) {
                    continue;
                }
                s.committed
            };
            if flush_current(&app, &doc, false, true).await.is_err() {
                let warn = {
                    let mut s = doc.state.lock().unwrap();
                    s.committed == committed && !s.frozen && !std::mem::replace(&mut s.autosave_warned, true)
                };
                if warn {
                    let _ = doc.event(&app, json!(["autosave-failed"]));
                }
                drop(guard);
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    });
}

#[test]
fn autosave_uses_idle_and_continuous_edit_deadlines() {
    let mut s = ViewState { open: true, dirty: true, dirty_since: 100, ..Default::default() };
    assert_eq!(autosave_delay(&s, 100), Some(30_000));
    assert_eq!(autosave_delay(&s, 30_100), Some(0));
    s.last_activity = 300_000;
    assert_eq!(autosave_delay(&s, 300_000), Some(100));
    assert_eq!(autosave_delay(&s, 300_100), Some(0));
    s.frozen = true;
    assert_ne!(autosave_delay(&s, 300_100), Some(0));
    s.frozen = false;
    s.saving = true;
    assert_ne!(autosave_delay(&s, 300_100), Some(0));
    s.saving = false;
    s.dirty = false;
    assert_eq!(autosave_delay(&s, 300_100), None);
    s.dirty = true;
    s.uncertain = true;
    assert_eq!(autosave_delay(&s, 300_100), None);
}

async fn access(app: &AppHandle, doc: &Document, op: &str, source: Option<&str>) -> Result<Value> {
    let e = app.state::<Engine>();
    let id = uid();
    let rx = e.wait(&doc.label, &id);
    e.send(
        json!({"type":"CHECK_ACCESS","id":id,"document":doc.id,"operation":op,"source":source}),
    )?;
    e.result(&doc.label, &id, rx, 3).await
}
pub fn focus(app: AppHandle, doc: Arc<Document>, focused: bool) {
    if !app.state::<Engine>().managed || doc.validator.is_some() {
        return;
    }
    let serial = {
        let mut s = doc.state.lock().unwrap();
        s.focus_epoch += 1;
        s.allowed = false;
        s.focus_epoch
    };
    if !focused {
        let _ = app.state::<Engine>().state_event(&app, &doc);
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let e = handle.state::<Engine>();
            if !e.documents().iter().any(|d| {
                d.window(&handle)
                    .is_ok_and(|w| w.is_focused().unwrap_or(false))
            }) {
                e.clear_clip();
            }
        });
        return;
    }
    tauri::async_runtime::spawn(async move {
        let grant = access(&app, &doc, "focus", None).await;
        let e = app.state::<Engine>();
        if e.doc(&doc.label).is_err() {
            return;
        }
        let allowed = grant.is_ok_and(|v| v["allowed"] == true);
        {
            let mut s = doc.state.lock().unwrap();
            if s.focus_epoch != serial {
                return;
            }
            s.allowed = allowed;
        }
        if allowed {
            let _ = e.state_event(&app, &doc);
        } else {
            e.forget(&app, &doc);
            let _ = e.send(json!({"type":"CLOSED","document":doc.id,"reason":"revoked"}));
            e.exit_if_idle(&app);
        }
    });
}
pub async fn clipboard(app: &AppHandle, doc: &Document, data: &Value) -> Result<Value> {
    let e = app.state::<Engine>();
    let op = data["operation"].as_str().unwrap_or("");
    let allowed = || {
        let s = doc.state.lock().unwrap();
        !doc.readonly && !s.frozen && !s.closing && (s.allowed || doc.local.is_some())
    };
    let active = || {
        allowed()
            && e.doc(&doc.label).is_ok()
            && doc
                .window(app)
                .is_ok_and(|w| w.is_focused().unwrap_or(false))
    };
    if !active() {
        return Ok(Value::Null);
    }
    if doc.local.is_some() {
        if op == "paste" {
            return ui::paste();
        }
        return Ok(Value::Null);
    }
    if op == "write" {
        e.clear_clip();
    }
    let epoch = e.clip_epoch.load(Ordering::SeqCst);
    let source = match op {
        "external" | "write" => None,
        "local" => doc
            .state
            .lock()
            .unwrap()
            .local_copy
            .clone()
            .filter(|c| c.1 > now())
            .map(|c| c.0),
        "read" | "peek" => e
            .clipboard
            .lock()
            .unwrap()
            .as_ref()
            .filter(|c| c.until > now())
            .map(|c| c.source.clone()),
        _ => return Ok(Value::Null),
    };
    if source.is_none() && !matches!(op, "external" | "write") {
        return Ok(Value::Null);
    }
    let grant = access(app, doc, op, source.as_deref()).await?;
    if !active() || grant["allowed"] != true || e.clip_epoch.load(Ordering::SeqCst) != epoch {
        return Ok(Value::Null);
    }
    if op == "write" {
        let source = wire::id(&grant["source"])?.to_owned();
        let until = grant["until"].as_u64().unwrap_or(0).min(now() + 120000);
        if until <= now() {
            return Ok(Value::Null);
        }
        let data = &data["data"];
        let text = data["text"].as_str().unwrap_or("");
        let internal = data["internal"].as_str().unwrap_or("");
        let prefix = match file::ext(&doc.name).as_str() {
            "docx" => "docData;",
            "xlsx" | "csv" => "xslData;",
            "pptx" => "pptData;",
            _ => return Ok(Value::Null),
        };
        if text.len() + internal.len() > 8 << 20
            || (text.is_empty() && internal.is_empty())
            || (!internal.is_empty() && !internal.starts_with(prefix))
        {
            return Ok(Value::Null);
        }
        let mut clipboard = e.clipboard.lock().unwrap();
        if e.clip_epoch.load(Ordering::SeqCst) != epoch {
            return Ok(Value::Null);
        }
        doc.state.lock().unwrap().local_copy = Some((source.clone(), until));
        *clipboard = Some(Clip {
            source,
            until,
            data: json!({"text":text,"internal":internal}),
        });
        return Ok(json!(until));
    }
    if matches!(op, "external" | "local") {
        return Ok(json!(true));
    }
    let clip = e.clipboard.lock().unwrap();
    Ok(clip
        .as_ref()
        .filter(|c| Some(&c.source) == source.as_ref() && c.until > now())
        .map(|c| {
            if op == "peek" {
                json!(c.until)
            } else {
                c.data.clone()
            }
        })
        .unwrap_or(Value::Null))
}

async fn flush(app: &AppHandle, doc: &Document, freeze: bool) -> Result<()> {
    let _serial = doc.flush.lock().await;
    flush_current(app, doc, freeze, false).await
}

async fn flush_current(app: &AppHandle, doc: &Document, freeze: bool, automatic: bool) -> Result<()> {
    let e = app.state::<Engine>();
    e.doc(&doc.label)?;
    {
        let s = doc.state.lock().unwrap();
        if !s.open || s.uncertain {
            return Err("文档尚未就绪或保存未确认".into());
        }
    }
    if doc.readonly {
        return Ok(());
    }
    let id = uid();
    let rx = e.wait(&doc.label, &id);
    doc.event(app, json!(["flush", id, freeze, automatic]))?;
    let clean = e.result(&doc.label, &id, rx, 28).await?;
    let s = doc.state.lock().unwrap();
    if clean == true && !s.dirty && !s.saving && !s.writing && !s.uncertain {
        Ok(())
    } else {
        Err("仍有未保存的修改".into())
    }
}
pub async fn close(
    app: &AppHandle,
    docs: Vec<Arc<Document>>,
    request: Option<String>,
    update: bool,
) -> Result<()> {
    let e = app.state::<Engine>();
    if e.busy.swap(true, Ordering::SeqCst) {
        if let Some(id) = request {
            e.send(json!({"type":"CANCEL","id":id}))?;
        }
        return Ok(());
    }
    let result: Result<()> = async {
        for doc in &docs {
            doc.state.lock().unwrap().closing = true;
            doc.window(app)?.set_enabled(false).map_err(err)?;
        }
        for doc in &docs {
            if !doc.readonly && doc.state.lock().unwrap().open {
                let id = uid();
                let rx = e.wait(&doc.label, &id);
                doc.event(app, json!(["inspect", id]))?;
                e.result(&doc.label, &id, rx, 5).await?;
                let changes = {
                    let s = doc.state.lock().unwrap();
                    s.dirty || s.saving || s.writing || s.uncertain
                };
                if changes {
                    if update {
                        flush(app, doc, true).await?;
                    } else {
                        let choice = rfd::AsyncMessageDialog::new()
                            .set_title("VaultOffice")
                            .set_description("将修改保存到原文件？")
                            .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
                                "保存".into(),
                                "放弃修改".into(),
                                "取消".into(),
                            ))
                            .show()
                            .await;
                        match choice.to_string().as_str() {
                            "保存" | "Yes" => flush(app, doc, false).await?,
                            "放弃修改" | "No" => {
                                if let Some(local) = &doc.local {
                                    if let Some(rec) = local.lock().unwrap().recovery.as_mut() {
                                        rec.discard()?;
                                    }
                                }
                            }
                            _ => return Err("已取消".into()),
                        }
                    }
                }
            }
        }
        if !update {
            for doc in &docs {
                e.forget(app, doc);
                if e.managed {
                    e.send(
                        json!({"type":"CLOSED","document":doc.id,"id":request,"reason":"closed"}),
                    )?;
                }
            }
        }
        Ok(())
    }
    .await;
    for doc in &docs {
        if let Ok(win) = doc.window(app) {
            let enabled = {
                let mut s = doc.state.lock().unwrap();
                s.closing = false;
                if update && result.is_ok() {
                    s.frozen = true;
                }
                !s.frozen
            };
            let _ = win.set_enabled(enabled);
        }
    }
    if let Some(id) = request {
        e.send(json!({"type":if result.is_ok(){"PREPARED"}else{"CANCEL"},"id":id}))?;
    }
    e.busy.store(false, Ordering::SeqCst);
    e.exit_if_idle(app);
    result
}
struct Incoming {
    meta: Value,
    length: usize,
    bytes: Zeroizing<Vec<u8>>,
}
pub fn start(app: AppHandle) {
    let guard = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let e = guard.state::<Engine>();
        if e.ended.load(Ordering::SeqCst) {
            break;
        }
        if e.last_ping.lock().unwrap().elapsed() > Duration::from_secs(15) {
            e.end(&guard);
            break;
        }
        if e.clipboard
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|c| c.until <= now())
        {
            e.clear_clip();
            e.exit_if_idle(&guard);
        }
    });
    std::thread::spawn(move || {
        let _ = listen(&app);
        app.state::<Engine>().end(&app);
    });
}
fn listen(app: &AppHandle) -> Result<()> {
    let e = app.state::<Engine>();
    let mut input = BufReader::new(std::io::stdin().lock());
    let (hello, _) = wire::receive(&mut input)?;
    if hello["type"] != "HELLO"
        || hello["version"] != 2
        || !hello["caps"]
            .as_array()
            .is_some_and(|s| s.contains(&json!("save-receipts")))
    {
        return Err("协议版本不匹配".into());
    }
    let mut caps = CAPS.to_vec();
    caps.push("host-icon");
    let convert_pdf = hello["caps"].as_array().is_some_and(|s| s.contains(&json!("convert-pdf")));
    if convert_pdf {
        caps.push("convert-pdf");
    }
    let kernel = crate::integrity::KERNEL.lock().unwrap().clone();
    e.send(json!({"type":"READY","version":2,"challenge":wire::id(&hello["challenge"])?,"pid":std::process::id(),"packaged":true,"caps":caps,"kernelSha256":kernel}))?;
    let mut incoming = HashMap::<String, Incoming>::new();
    let mut revoked = HashSet::<String>::new();
    let mut icon_allowed = hello["caps"]
        .as_array()
        .is_some_and(|s| s.contains(&json!("host-icon")));
    loop {
        let (m, body) = wire::receive(&mut input)?;
        let kind = wire::id(&m["type"])?;
        if convert_pdf && !matches!(kind, "OPEN" | "CHUNK" | "END" | "PING" | "REVOKE" | "EXIT" | "APPEARANCE" | "HOST_ICON") {
            return Err("转换会话不支持该操作".into());
        }
        if std::env::var_os("VAULTOFFICE_TEST_TRACE").is_some() && !matches!(kind, "PING" | "CHUNK")
        {
            eprintln!("received {kind}");
        }
        match kind {
            "PING" => {
                *e.last_ping.lock().unwrap() = Instant::now();
                e.send(json!({"type":"PONG"}))?;
            }
            "APPEARANCE" => {
                let theme = match m["theme"].as_str() {
                    Some("dark") => Some(tauri::Theme::Dark),
                    Some("light") => Some(tauri::Theme::Light),
                    Some("system") => None,
                    _ => return Err("主题无效".into()),
                };
                *e.theme.lock().unwrap() = theme;
                app.set_theme(theme);
                for w in app.webview_windows().values() {
                    let _ = w.set_theme(theme);
                    #[cfg(windows)]
                    crate::windows::refresh_caption(w);
                }
                for doc in e.documents() {
                    let _ = doc.event(app, json!(["appearance", m["theme"]]));
                }
            }
            "HOST_ICON" => {
                if !icon_allowed || body.len() < 24 || &body[..8] != b"\x89PNG\r\n\x1a\n" {
                    return Err("图标无效".into());
                }
                let width = u32::from_be_bytes(body[16..20].try_into().unwrap());
                if width == 0 || width > 1024 || body[16..20] != body[20..24] {
                    return Err("图标尺寸无效".into());
                }
                *e.icon.lock().unwrap() = Some(
                    tauri::image::Image::from_bytes(&body)
                        .map_err(err)?
                        .to_owned(),
                );
                icon_allowed = false;
            }
            "OPEN" => {
                icon_allowed = false;
                let id = wire::id(&m["id"])?.to_owned();
                wire::id(&m["version"])?;
                let name = m["fileName"].as_str().ok_or("文件名无效")?;
                let ext = file::ext(name);
                if (m["convertPdf"] == true) != convert_pdf
                    || (convert_pdf && (m["readonly"] != true || !matches!(ext.as_str(), "docx" | "xlsx" | "pptx")
                        || !incoming.is_empty() || !e.documents().is_empty()))
                {
                    return Err("PDF 转换请求无效".into());
                }
                let length = m["length"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or("文件长度无效")?;
                let reserved = incoming.values().map(|i| i.length as u64).sum::<u64>();
                if e.busy.load(Ordering::SeqCst)
                    || incoming.len() >= 8
                    || incoming.contains_key(&id)
                    || e.find(&id).is_some()
                    || revoked.contains(&id)
                    || name.len() > 1020
                    || name
                        .chars()
                        .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
                    || !matches!(ext.as_str(), "docx" | "xlsx" | "csv" | "pptx" | "pdf")
                    || (length == 0 && ext != "csv")
                    || (length as u64).saturating_add(reserved) > ui::memory_budget()
                    || !m["readonly"].is_boolean()
                    || (!m["watermark"].is_null()
                        && !["user", "device"].iter().all(|k| {
                            m["watermark"][k]
                                .as_str()
                                .is_some_and(|s| s.chars().count() <= 256)
                        }))
                {
                    return Err("打开请求无效".into());
                }
                incoming.insert(
                    id,
                    Incoming {
                        meta: m,
                        length,
                        bytes: Zeroizing::new(Vec::new()),
                    },
                );
            }
            "CHUNK" => {
                let id = wire::id(&m["id"])?;
                if revoked.contains(id) {
                    continue;
                }
                let item = incoming.get_mut(id).ok_or("分块无所属文档")?;
                if body.is_empty()
                    || m["offset"] != item.bytes.len()
                    || body.len() > item.length - item.bytes.len()
                {
                    return Err("分块无效".into());
                }
                item.bytes.try_reserve(body.len()).map_err(|_| "内存不足")?;
                item.bytes.extend_from_slice(&body);
            }
            "END" => {
                let id = wire::id(&m["id"])?;
                if revoked.remove(id) {
                    continue;
                }
                let mut i = incoming.remove(id).ok_or("未知传输")?;
                let name = i.meta["fileName"].as_str().unwrap();
                if i.bytes.len() != i.length {
                    return Err("文件接收不完整".into());
                }
                if let Err(message) = file::validate_for_open(&i.bytes, name) {
                    e.send(json!({"type":"OPEN_FAILED","id":id,"code":"INVALID_DOCUMENT","message":message}))?;
                    continue;
                }
                if file::ext(name) == "pdf" {
                    i.meta["readonly"] = json!(true);
                }
                let bytes = std::mem::take(&mut *i.bytes);
                let d = Arc::new(Document::new(&i.meta, Arc::new(bytes), None, None));
                e.docs.lock().unwrap().insert(d.label.clone(), d.clone());
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if ui::show_registered(&app, &d).is_err() {
                        let e = app.state::<Engine>();
                        e.forget(&app, &d);
                        let _ =
                            e.send(json!({"type":"OPEN_FAILED","id":d.id,"code":"OPEN_FAILED"}));
                    }
                });
            }
            "COMMITTED" | "REJECTED" => {
                if let Some(d) = e.find(wire::id(&m["document"])?) {
                    let id = wire::id(&m["id"])?.to_owned();
                    e.reply(&d.label, &id, m);
                }
            }
            "ACCESS_RESULT" => {
                let id = wire::id(&m["id"])?.to_owned();
                for d in e.documents() {
                    e.reply(&d.label, &id, m.clone());
                }
            }
            "FOCUS" | "FOCUS_QUERY" => {
                let id = wire::id(&m["id"])?;
                let mut focused = false;
                if let Some(w) = e.find(id).and_then(|d| d.window(app).ok()) {
                    if kind == "FOCUS" {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    focused = w.is_focused().unwrap_or(false);
                }
                e.send(json!({"type":"FOCUS_STATE","id":id,"focused":focused}))?;
            }
            "FLUSH" => {
                let d = e.find(wire::id(&m["document"])?).ok_or("文档不存在")?;
                let id = wire::id(&m["id"])?.to_owned();
                let freeze = m["freeze"].as_bool().ok_or("冻结参数无效")?;
                // Apply input changes in wire order. A RESUME received while an
                // export runs must not be undone by a queued FLUSH task.
                if freeze {
                    d.state.lock().unwrap().frozen = true;
                    if d.window(app).and_then(|w| w.set_enabled(false).map_err(err)).is_err() {
                        e.send(json!({"type":"FLUSHED","id":id,"document":d.id,"ok":false,"dirty":true}))?;
                        continue;
                    }
                }
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    let ok = flush(&a, &d, freeze).await.is_ok();
                    let s = d.state.lock().unwrap();
                    let _=a.state::<Engine>().send(json!({"type":"FLUSHED","id":id,"document":d.id,"version":s.base,"generation":s.committed,"ok":ok,"dirty":s.dirty}));
                });
            }
            "RESUME" => {
                for d in e.documents() {
                    let enabled = {
                        let mut s = d.state.lock().unwrap();
                        s.frozen = false;
                        !s.closing
                    };
                    if let Ok(w) = d.window(app) {
                        let _ = w.set_enabled(enabled);
                    }
                }
            }
            "PREPARE_CLOSE" => {
                let id = wire::id(&m["id"])?.to_owned();
                let ds = if m["document"].is_null() {
                    e.documents()
                } else {
                    match e.find(wire::id(&m["document"])?) {
                        Some(d) => vec![d],
                        None => {
                            e.send(json!({"type":"CANCEL","id":id}))?;
                            continue;
                        }
                    }
                };
                let a = app.clone();
                let update = m["intent"] == "update";
                tauri::async_runtime::spawn(async move {
                    let _ = close(&a, ds, Some(id), update).await;
                });
            }
            "REVOKE" | "EXIT" => {
                e.clear_clip();
                if m["document"].is_null() {
                    e.send(json!({"type":"REVOKED"}))?;
                    return Ok(());
                }
                let id = wire::id(&m["document"])?;
                if incoming.remove(id).is_some() {
                    if revoked.len() >= 8 {
                        return Err("撤权传输过多".into());
                    }
                    revoked.insert(id.into());
                }
                if let Some(d) = e.find(id) {
                    e.forget(app, &d);
                }
                e.send(json!({"type":"REVOKED","document":id}))?;
                if incoming.is_empty() {
                    e.exit_if_idle(app);
                }
            }
            _ => return Err("未知受管命令".into()),
        }
    }
}
