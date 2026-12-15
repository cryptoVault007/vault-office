use crate::{engine::*, file};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{
    http::{Request, Response},
    AppHandle, Manager,
};
#[cfg(windows)]
pub const HOST: &str = "https://vault-host.localhost";
#[cfg(windows)]
pub const SDK: &str = "https://vault-sdk.localhost";
#[cfg(not(windows))]
pub const HOST: &str = "vault-host://localhost";
#[cfg(not(windows))]
pub const SDK: &str = "vault-sdk://localhost";
pub fn host_url(page: &str) -> tauri::WebviewUrl {
    tauri::WebviewUrl::CustomProtocol(format!("{HOST}/{page}").parse().unwrap())
}

fn origins(s: &str) -> String {
    s.replace("https://vault-host.invalid", HOST)
        .replace("https://vault-editor.invalid", SDK)
        .replace("__EDITOR_ORIGIN__", SDK)
}
fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "wasm" => "application/wasm",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "gif" => "image/gif",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "xml" => "application/xml",
        "txt" => "text/plain",
        _ => "application/octet-stream",
    }
}
// These modules are loaded on demand by the upstream assistant. Keep them
// unavailable to container documents and to the hidden save validator.
fn assistant_resource(path: &str) -> bool {
    path.starts_with("/assets/agent-plugin-")
        || path.starts_with("/assets/wllama-")
        || path.starts_with("/assets/webllm.worker-")
        || path == "/assets/lib-BCIeHzAg.js"
}

// The pinned distribution suppresses the assistant in every iframe. Only its
// onboarding function calls this imported predicate in the editor entry. Scope
// the override to that function so embed document handling and WebMCP stay intact.
fn local_assistant_entry(raw: Vec<u8>) -> std::result::Result<Vec<u8>, &'static str> {
    let source = String::from_utf8(raw).map_err(|_| "AI 编辑器资源无效")?;
    let start = "function Ft(){let e=Pt()";
    if !source.contains(start) {
        return Err("AI 编辑器资源版本不符");
    }
    Ok(source.replacen(start, "function Ft(){const a=()=>false;let e=Pt()", 1).into_bytes())
}

pub fn failure(status: u16, error: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .body(error.as_bytes().to_vec())
        .unwrap()
}
const NOTICES: [&str; 11] = [
    "NOTICE",
    "LICENSE",
    "docs/font-licenses.md",
    "docs/changelogs/2026-08-22-font-licensing.md",
    "ran-fonts/OFL-LICENSE.txt",
    "licenses/llama-cpp-MIT.txt",
    "licenses/wllama-MIT.txt",
    "web-apps/vendor/monaco/monaco/LICENSE",
    "web-apps/vendor/monaco/monaco/ThirdPartyNotices.txt",
    "web-apps/vendor/monaco/monaco-for-ie/LICENSE",
    "web-apps/vendor/monaco/monaco-for-ie/ThirdPartyNotices.txt",
];
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
pub async fn serve(
    app: AppHandle,
    label: String,
    host: bool,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let e = app.state::<Engine>();
    let Ok(decoded) = percent_encoding::percent_decode_str(request.uri().path()).decode_utf8()
    else {
        return failure(400, "资源路径无效");
    };
    let path = decoded.as_ref();
    if host && label.starts_with("about-") && path == "/about.html" && request.method() == "GET" {
        let mut html=String::from("<!doctype html><meta charset=utf-8><title>关于 VaultOffice</title><h1>VaultOffice</h1><p>Tauri 2 · 离线编辑器</p>");
        for name in NOTICES {
            match e.archive.read(&format!("/{name}")) {
                Ok(bytes) => html.push_str(&format!(
                    "<details><summary>{}</summary><pre>{}</pre></details>",
                    escape(name),
                    escape(&String::from_utf8_lossy(&bytes))
                )),
                Err(error) if e.managed && error.kind() != std::io::ErrorKind::NotFound => {
                    e.end(&app);
                    return failure(500, "编辑器资源校验失败，请修复安装");
                }
                Err(_) => {}
            }
        }
        let exe = std::env::current_exe().ok();
        let resources = exe.as_ref().and_then(|path| path.parent()).map(|dir| {
            #[cfg(target_os = "macos")]
            { dir.join("../Resources") }
            #[cfg(not(target_os = "macos"))]
            { dir.join("resources") }
        });
        if let Some(resources) = resources {
            for name in ["LICENSE", "NOTICE", "CHANGES.md", "SOURCE.md", "THIRD-PARTY.md"] {
                if let Ok(bytes) = std::fs::read(resources.join(name)) {
                    html.push_str(&format!(
                        "<details><summary>{}</summary><pre>{}</pre></details>",
                        escape(name),
                        escape(&String::from_utf8_lossy(&bytes))
                    ));
                }
            }
        }
        return Response::builder()
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Security-Policy", "default-src 'none'")
            .body(html.into_bytes())
            .unwrap();
    }
    if host && label.starts_with("audience-") {
        return crate::presenter::page(&app, &label, &request);
    }
    let doc = match e.doc(&label) {
        Ok(d) => d,
        Err(_) => return failure(403, "窗口已关闭"),
    };
    if host && path.starts_with("/native/") {
        if request.method() != "POST"
            || request
                .headers()
                .get("X-Vault-Window")
                .and_then(|h| h.to_str().ok())
                != Some(&doc.key)
        {
            return failure(403, "窗口身份无效");
        }
        let content_type = if matches!(path, "/native/bytes" | "/native/editor-bytes") {
            "application/octet-stream"
        } else {
            "application/json"
        };
        return match native(&app, &doc, request).await {
            Ok(body) => Response::builder()
                .header("Cache-Control", "no-store")
                .header("Content-Type", content_type)
                .body(body)
                .unwrap(),
            Err(message) => failure(422, &message),
        };
    }
    if !host && path == "/vault-proofing" && request.method() == "POST"
        && !e.managed && !doc.readonly && doc.local.is_some() && doc.validator.is_none()
        && file::ext(&doc.name) == "docx" && request.body().len() <= 65536
        && request.headers().get("X-Vault-Proofing").is_some_and(|value| value == "1")
        && match request.headers().get("Origin") {
            Some(origin) if origin == SDK => true,
            #[cfg(not(windows))]
            origin => origin.is_none_or(|value| value == "null"),
            #[cfg(windows)]
            _ => false,
        }
    {
        let input = request.into_body();
        return match tauri::async_runtime::spawn_blocking(move || crate::proofing::check(&input)).await {
            Ok(Ok(data)) => Response::builder()
                .header("Content-Type", "application/json")
                .header("Cache-Control", "no-store")
                .body(data).unwrap(),
            _ => failure(422, "无法使用本机词典"),
        };
    }
    if request.method() != "GET"
        || path.contains("..")
        || request.headers().contains_key("service-worker")
        || path == "/sw.js"
    {
        return failure(403, "");
    }
    let normal = !e.managed && doc.local.is_some() && doc.validator.is_none();
    let clipboard = if normal && !doc.readonly {
        format!("(self \"{SDK}\")")
    } else {
        "()".into()
    };
    let mime_type;
    let content = if host {
        mime_type = mime(path);
        match path {
            "/host.html" => {
                let mut html = origins(include_str!("../../office/host.html"));
                if let Some(theme) = *e.theme.lock().unwrap() {
                    html = html.replacen("<html ", &format!("<html data-appearance=\"{theme}\" "), 1);
                }
                if normal {
                    // Chromium's native PDF viewer cannot render the SDK's print
                    // stream in any sandboxed frame, even with allow-modals.
                    html = html.replace(" sandbox=\"allow-scripts allow-same-origin\"", "");
                }
                html.replace("<script type=\"module\"", &format!("<script src=\"/bridge.js\" data-session=\"{}\"></script><script type=\"module\"",doc.key)).into_bytes()
            },
            "/bridge.js"=>origins(include_str!("../../office/bridge.js")).into_bytes(),
            "/host.js"=>origins(include_str!("../../office/host.js")).into_bytes(),
            "/watermark.mjs"=>include_bytes!("../../office/watermark.mjs").to_vec(),
            _=>return failure(404,""),
        }
    } else {
        if !normal && assistant_resource(path) {
            return failure(403, "");
        }
        let path = if path == "/editor" {
            "/editor.html"
        } else {
            path
        };
        let rust_script = match path {
            "/libs/sheetjs/convert.worker.js" if file::ext(&doc.name) == "csv" => {
                Some(include_str!("../../office/csv-worker.js"))
            }
            "/vault-editor-controls.js" => Some(include_str!("../../office/editor-controls.js")),
            "/vault-legacy.js" if normal => Some(include_str!("../../office/legacy-import.js")),
            "/vault-word.js" => Some(include_str!("../../office/word-compat.js")),
            "/vault-presentation.js" => Some(include_str!("../../office/presentation-compat.js")),
            "/vault-editor-validation.js" if doc.validator.is_some() => Some(include_str!("../../office/editor-validation.js")),
            "/vault-editor-clipboard.js" => Some(include_str!("../../office/editor-clipboard.js")),
            _ => None,
        };
        if let Some(s) = rust_script {
            mime_type = "text/javascript";
            origins(s).into_bytes()
        } else {
            let raw = match e.archive.read(path) {
                Ok(v) => v,
                Err(error) if e.managed && error.kind() != std::io::ErrorKind::NotFound => {
                    e.end(&app);
                    return failure(500, "编辑器资源校验失败，请修复安装");
                }
                Err(_) => return failure(404, ""),
            };
            if normal
                && !doc.readonly
                && matches!(
                    path,
                    "/sdkjs/word/sdk-all-min.js" | "/sdkjs/cell/sdk-all-min.js"
                )
            {
                mime_type = mime(path);
                let mut js = raw;
                js.extend_from_slice(br#"
;(function() {
    const api = (window.Asc?.asc_docs_api || window.Asc?.spreadsheet_api)?.prototype;
    if (api) api.asc_isProtectionSupport = api.asc_setCurrentPassword = api.asc_resetPassword = () => false;
})();"#);
                if path == "/sdkjs/word/sdk-all-min.js" && file::ext(&doc.name) == "docx" {
                    js.push(b'\n');
                    js.extend_from_slice(include_bytes!("../../office/proofing.js"));
                }
                js
            } else if path == "/sdkjs/cell/sdk-all.js" {
                mime_type = mime(path);
                let mut js = raw;
                js.extend_from_slice(b"\n;");
                js.extend_from_slice(include_bytes!("../../office/excel-compat.js"));
                js.extend_from_slice(b"\n;");
                js.extend_from_slice(include_bytes!("../../office/solver-compat.js"));
                if normal && !doc.readonly && file::ext(&doc.name) == "xlsx" {
                    js.extend_from_slice(b"\n;");
                    js.extend_from_slice(include_bytes!("../../office/query-compat.js"));
                }
                js
            } else if path == "/sdkjs/word/sdk-all.js" {
                mime_type = mime(path);
                // Use the SDK's existing inter-letter spacing for the last line too.
                String::from_utf8_lossy(&raw).replacen(
                    "case AscCommon.align_Justify:h.ParaEnd||h.LineBreak",
                    "case AscCommon.align_Justify:if(this.vaultDistribute&&!z&&h.Letters>1){A=p.X;u=Math.max(0,(y-p.W)/(h.Letters-1));break}h.ParaEnd||h.LineBreak", 1
                ).into_bytes()
            } else if matches!(path, "/web-apps/apps/documenteditor/main/app.js" | "/web-apps/apps/documenteditor/main/code.js") {
                // Layout and Print Preview each construct their own Normal preset.
                // Only a user choosing it should change an existing section.
                mime_type = mime(path);
                const PRESET: &str = r#"/^(ca|us)$/i.test(Common.Utils.InternalSettings.get("de-config-region"))?[25.4,25.4,25.4,25.4]:[20,30,20,15]"#;
                let Ok(mut js) = String::from_utf8(raw) else { return failure(422, "编辑器脚本无效"); };
                if let Some(at) = js.find(PRESET) {
                    js.insert_str(at, r#"/^zh([-_](cn|hans))?$/i.test(Common.Locale.getCurrentLanguage())?[25.4,31.75,25.4,31.75]:"#);
                }
                js.into_bytes()
            } else if path == "/web-apps/apps/documenteditor/main/locale/zh.json" {
                mime_type = mime(path);
                let Ok(mut labels) = serde_json::from_slice::<Value>(&raw) else {
                    return failure(422, "语言资源无效");
                };
                for (key, caption) in [
                    ("Common.Controllers.Shortcuts.txtDescriptionUpdateFields", "更新域（例如目录）。"),
                    ("DE.Controllers.Main.errorNoTOC", "没有要更新的目录。可以从“引用”选项卡插入一个。"),
                    ("DE.Views.DocumentHolder.advancedParagraphText", "段落…"),
                    ("DE.Views.DocumentHolder.textEditField", "编辑域"),
                    ("DE.Views.DocumentHolder.textFieldCodes", "切换域代码"),
                    ("DE.Views.DocumentHolder.textRefreshField", "更新域"),
                    ("DE.Views.DocumentHolder.textUpdateAll", "更新整个目录"),
                    ("DE.Views.Links.capBtnContentsUpdate", "更新目录"),
                    ("DE.Views.Links.textUpdateAll", "更新整个目录"),
                    ("DE.Views.PageMarginsDialog.textTitle", "页边距"),
                    ("DE.Views.ParagraphSettings.strIndentsSpecial", "特殊格式"),
                    ("DE.Views.ParagraphSettings.textFirstLine", "首行缩进"),
                    ("DE.Views.ParagraphSettings.textHanging", "悬挂缩进"),
                    ("DE.Views.ParagraphSettingsAdvanced.strIndentsSpecial", "特殊格式"),
                    ("DE.Views.ParagraphSettingsAdvanced.strParagraphLine", "换行和分页"),
                    ("DE.Views.ParagraphSettingsAdvanced.strTabs", "制表位"),
                    ("DE.Views.ParagraphSettingsAdvanced.textBodyText", "正文"),
                    ("DE.Views.ParagraphSettingsAdvanced.textFirstLine", "首行缩进"),
                    ("DE.Views.ParagraphSettingsAdvanced.textHanging", "悬挂缩进"),
                    ("DE.Views.ParagraphSettingsAdvanced.textTitle", "段落"),
                    ("DE.Views.PrintWithPreview.txtLandscape", "横向"),
                    ("DE.Views.PrintWithPreview.txtMargins", "页边距"),
                    ("DE.Views.Toolbar.capBtnColumns", "分栏"),
                    ("DE.Views.Toolbar.capBtnInsPagebreak", "分隔符"),
                    ("DE.Views.Toolbar.capBtnMargins", "页边距"),
                    ("DE.Views.Toolbar.capBtnPageOrient", "纸张方向"),
                    ("DE.Views.Toolbar.capBtnPageSize", "纸张大小"),
                    ("DE.Views.Toolbar.textBottom", "下："),
                    ("DE.Views.Toolbar.textColumnsCustom", "更多分栏…"),
                    ("DE.Views.Toolbar.textLandscape", "横向"),
                    ("DE.Views.Toolbar.textLineSpaceOptions", "行距选项…"),
                    ("DE.Views.Toolbar.textPageMarginsCustom", "自定义页边距…"),
                    ("DE.Views.Toolbar.textRight", "右："),
                    ("DE.Views.Toolbar.textTabCollaboration", "审阅"),
                    ("DE.Views.Toolbar.textTop", "上："),
                ] {
                    if let Some(value) = labels.get_mut(key) {
                        *value = Value::String(caption.into());
                    }
                }
                labels.to_string().into_bytes()
            } else if normal && path == "/assets/editor-_AEyVqVP.js" {
                mime_type = mime(path);
                match local_assistant_entry(raw) {
                    Ok(script) => script,
                    Err(error) => return failure(422, error),
                }
            } else if path == "/sdkjs/common/wasm/x2t/x2t.wasm.br" {
                mime_type = "application/wasm";
                match crate::archive::converter(&raw) {
                    Ok(decoded) => decoded,
                    Err(e) if e.kind() == std::io::ErrorKind::OutOfMemory => return failure(507, "加载文档转换器时内存不足"),
                    Err(_) => return failure(422, "转换器损坏"),
                }
            } else if path.ends_with(".html") {
                mime_type = mime(path);
                let mut injections = String::new();
                if path == "/editor.html" {
                    if doc.validator.is_some() {
                        injections.push_str("<script src=\"/vault-editor-validation.js\"></script>");
                    }
                    injections
                        .push_str("<script src=\"/web-apps/apps/api/documents/api.js\"></script>");
                } else if path.ends_with("editor/main/index.html") {
                    let family = match path {
                        "/web-apps/apps/documenteditor/main/index.html"
                        | "/web-apps/apps/pdfeditor/main/index.html" => Some("word"),
                        "/web-apps/apps/spreadsheeteditor/main/index.html" => Some("cell"),
                        "/web-apps/apps/presentationeditor/main/index.html" => Some("slide"),
                        _ => None,
                    };
                    if let Some(family) = family {
                        for script in ["sdk-all-min.js", "sdk-all.js"] {
                            injections.push_str(&format!(
                                r#"<link rel="preload" as="script" href="/sdkjs/{family}/{script}">"#
                            ));
                        }
                    }
                    injections.push_str("<style>");
                    injections.push_str(include_str!("../../office/editor-dark.css"));
                    if family == Some("word") && !doc.readonly {
                        injections.push_str(include_str!("../../office/paragraph.css"));
                    }
                    injections.push_str("</style>");
                    let module = match path {
                        "/web-apps/apps/documenteditor/main/index.html" => Some("word"),
                        "/web-apps/apps/presentationeditor/main/index.html" => Some("presentation"),
                        _ => None,
                    };
                    if let Some(module) = module {
                        injections.push_str(&format!(r#"<script src="/vault-{module}.js" data-readonly="{}" data-mode="{}"></script>"#, doc.readonly, if normal {"normal"} else {"managed"}));
                    }
                }
                let pdf_print = if cfg!(target_os = "macos") && normal && path == "/editor.html" {
                    " data-pdf-print"
                } else { "" };
                injections.push_str(&format!("<script src=\"/vault-editor-controls.js\" data-mode=\"{}\" data-readonly=\"{}\"{pdf_print}></script>",if normal{"normal"}else{"managed"},doc.readonly));
                if !normal {
                    injections.push_str(&format!(
                        "<script src=\"/vault-editor-clipboard.js\" data-readonly=\"{}\"></script>",
                        doc.readonly
                    ));
                }
                let mut html = String::from_utf8_lossy(&raw).into_owned();
                if let Some(pos) = html
                    .find("<head")
                    .and_then(|i| html[i..].find('>').map(|j| i + j + 1))
                {
                    html.insert_str(pos, &injections);
                }
                html.into_bytes()
            } else {
                mime_type = mime(path);
                raw
            }
        }
    };
    let policy = if host {
        format!("default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-src {SDK}; frame-ancestors 'none'; base-uri 'none'")
    } else {
        // Only the assistant UI and its WebLLM worker use user-configured
        // endpoints. Document frames retain the same-origin connection policy.
        let endpoints = if normal && (path == "/editor" || path.starts_with("/assets/webllm.worker-")) {
            " https: http://localhost:* http://127.0.0.1:*"
        } else {
            ""
        };
        format!("default-src 'self' data: blob:; script-src 'self' 'unsafe-eval' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' data:; connect-src 'self' data: blob:{endpoints}; frame-ancestors 'self' {HOST}; object-src 'none'; form-action 'none'; base-uri 'self'")
    };
    Response::builder().header("Content-Type",mime_type).header("Cache-Control","no-store").header("Referrer-Policy","no-referrer")
        .header("Content-Security-Policy",policy).header("Permissions-Policy",format!("camera=(), microphone=(), display-capture=(), clipboard-read={clipboard}, clipboard-write={clipboard}")).body(content).unwrap()
}

// Keep the SDK snapshot and its exact export together, including concurrent Save As.
// The little-endian suffix is removed before ZIP validation or persistent storage.
async fn export_bytes(doc: &Document, req: Request<Vec<u8>>) -> Result<Vec<u8>> {
    if req.body().len() as u64 > crate::ui::memory_budget() {
        return Err("导出文件超过本次可用内存，请关闭其他文档后重试。".into());
    }
    let ext = file::ext(&doc.name);
    let mut bytes = req.into_body();
    if ext == "xlsx" {
        let original = doc.data.lock().unwrap().clone();
        return tauri::async_runtime::spawn_blocking(move || {
            file::validate(&bytes, "export.xlsx")?;
            crate::workbook_parts::restore(&original, bytes)
        })
        .await
        .map_err(err)?;
    }
    if !matches!(ext.as_str(), "docx" | "pptx") {
        return Ok(bytes);
    }
    let end = bytes.len().checked_sub(4).ok_or("缺少文档格式信息")?;
    let len = u32::from_le_bytes(bytes[end..].try_into().unwrap()) as usize;
    let start = end.checked_sub(len).ok_or("文档格式信息无效")?;
    let props: Value = serde_json::from_slice(&bytes[start..end]).map_err(err)?;
    bytes.truncate(start);
    let original = doc.data.lock().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || {
        file::validate(&bytes, &format!("export.{ext}"))?;
        if ext == "docx" {
            crate::word::restore(&original, bytes, &props)
        } else {
            crate::presentation::restore(&original, bytes, &props)
        }
    })
    .await
    .map_err(err)?
}

async fn native(app: &AppHandle, doc: &Arc<Document>, req: Request<Vec<u8>>) -> Result<Vec<u8>> {
    let e = app.state::<Engine>();
    let path = req.uri().path();
    if path == "/native/presenter" {
        return crate::presenter::handle(app, doc, &req);
    }
    if path == "/native/editor-bytes" {
        let original = doc.data.lock().unwrap().clone();
        let ext = file::ext(&doc.name);
        return tauri::async_runtime::spawn_blocking(move || {
            let (mut bytes, props) = match ext.as_str() {
                "docx" => crate::word::for_editor(&original)?,
                "pptx" => (
                    original.as_ref().clone(),
                    crate::presentation::shows(&original).unwrap_or(Value::Null),
                ),
                _ => return Err("不支持的编辑格式".into()),
            };
            // A tiny metadata suffix must not double a large document's capacity.
            let json = serde_json::to_vec(&props).map_err(err)?;
            let len = u32::try_from(json.len()).map_err(err)?;
            bytes.try_reserve_exact(json.len() + 4).map_err(|_| "内存不足")?;
            bytes.extend_from_slice(&json);
            bytes.extend_from_slice(&len.to_le_bytes());
            Ok(bytes)
        })
        .await
        .map_err(err)?;
    }
    if path == "/native/converted" && !e.managed && doc.validator.is_none() && !doc.readonly {
        let local = doc.local.as_ref().ok_or("当前文档无法导入")?;
        let bytes = req.into_body();
        if bytes.len() as u64 > crate::ui::memory_budget() {
            return Err("转换副本超过可用内存".into());
        }
        local.lock().unwrap().finish_conversion(&bytes)?;
        *doc.data.lock().unwrap() = Arc::new(bytes);
        return Ok(b"true".to_vec());
    }
    if path == "/native/bytes" {
        let bytes = doc.data.lock().unwrap().clone();
        if doc.validator.is_none()
            && file::ext(&doc.name) == "xlsx"
            && !doc
                .local
                .as_ref()
                .is_some_and(|v| v.lock().unwrap().conversion.is_some())
        {
            return tauri::async_runtime::spawn_blocking(move || file::workbook_for_editor(&bytes))
                .await.map_err(err)?;
        }
        return Ok(bytes.as_ref().clone());
    }
    if path == "/native/info" {
        let normal = !e.managed && doc.local.is_some() && doc.validator.is_none();
        let local = doc.local.as_ref().map(|v| v.lock().unwrap());
        let legacy = local
            .as_ref()
            .and_then(|v| v.conversion.as_ref().map(|c| c.0.clone()));
        let recovery = local.as_ref().is_some_and(|v| v.recovery.is_some());
        let restored = local.as_ref().is_some_and(|v| v.restored);
        return Ok(json!({"fileName":doc.name,"readonly":doc.readonly,"legacy":legacy,"recovery":recovery,"restored":restored,"watermark":doc.watermark,"appearance":*e.theme.lock().unwrap(),"mode":if normal{"normal"}else{"managed"}}).to_string().into_bytes());
    }
    if path == "/native/draft" && !e.managed && !doc.readonly && doc.validator.is_none() {
        let local = doc.local.as_ref().ok_or("只允许本地文件保存恢复草稿")?;
        let mut bytes = export_bytes(doc, req).await?;
        if let Some(encoding) = &doc.csv_encoding {
            bytes = encoding.encode(bytes)?;
        }
        e.doc(&doc.label)?;
        let mut local = local.lock().unwrap();
        let state = doc.state.lock().unwrap();
        if !state.open || !state.dirty || state.closing || state.writing {
            return Err("文档状态已改变".into());
        }
        local
            .recovery
            .as_mut()
            .ok_or("本次编辑不能更新恢复草稿")?
            .write(&bytes)?;
        return Ok(b"true".to_vec());
    }
    #[cfg(target_os = "macos")]
    if path == "/native/print-pdf" {
        if e.managed || doc.local.is_none() || doc.validator.is_some() {
            return Err("容器文档不允许打印".into());
        }
        let bytes = req.into_body();
        if bytes.len() as u64 > crate::ui::memory_budget() {
            return Err("打印数据超过可用内存".into());
        }
        file::validate(&bytes, "print.pdf")?;
        let window = doc.window(app)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            extern "C" {
                fn vault_print_pdf(window: *mut std::ffi::c_void, bytes: *const u8, len: usize) -> bool;
            }
            let shown = window.ns_window().is_ok_and(|parent| {
                // AppKit runs on this thread and PDFKit copies the buffer before returning.
                unsafe { vault_print_pdf(parent, bytes.as_ptr(), bytes.len()) }
            });
            let _ = tx.send(shown);
        }).map_err(err)?;
        if !rx.await.map_err(err)? {
            return Err("无法打开打印面板，请检查 PDF 打印权限并关闭其他对话框。".into());
        }
        return Ok(b"true".to_vec());
    }
    if path == "/native/save-as" {
        let local = doc.local.as_ref().ok_or("容器文档不允许另存为")?;
        if e.managed || doc.validator.is_some() {
            return Err("此窗口不允许另存为".into());
        }
        let ext = req.uri().query().and_then(|q| q.strip_prefix("ext=")).ok_or("缺少导出格式")?;
        // Other formats use the SDK's own export and the window download handler.
        if ext != file::ext(&doc.name) {
            return Err("导出文件格式与文档不符".into());
        }
        let directory = local.lock().unwrap().directory().to_owned();
        let stem = std::path::Path::new(&doc.name).file_stem().and_then(|s| s.to_str()).unwrap_or("document");
        let owner = doc.window(app)?;
        let chosen = rfd::AsyncFileDialog::new().set_parent(&owner)
            .set_title("另存为").set_directory(directory)
            .add_filter(ext.to_ascii_uppercase(), &[ext]).set_file_name(format!("{stem} - 副本.{ext}"))
            .save_file().await;
        let Some(target) = chosen else { return Ok(b"false".to_vec()); };
        if !target.path().extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case(ext)) {
            return Err("目标文件扩展名与导出格式不符。".into());
        }
        // The destination may change while the editor validates the exported copy.
        let existing = local.lock().unwrap().check_copy_target(target.path())?;
        let bytes = if doc.readonly {
            doc.data.lock().unwrap().clone()
        } else {
            let bytes = export_bytes(doc, req).await?;
            crate::managed::checked_export(app, doc, bytes).await?
        };
        e.doc(&doc.label)?;
        local.lock().unwrap().save_copy(target.path(), &bytes, existing)?;
        return Ok(b"true".to_vec());
    }
    if path == "/native/save" {
        let generation = req
            .uri()
            .query()
            .and_then(|q| q.strip_prefix("generation="))
            .and_then(|g| g.parse().ok())
            .ok_or("修改代次无效")?;
        if doc.readonly || doc.validator.is_some() {
            return Err("当前文档不能保存".into());
        }
        {
            let mut s = doc.state.lock().unwrap();
            if s.writing || !s.open || s.uncertain {
                return Err("保存正在进行或需重新打开文档核对".into());
            }
            s.writing = true;
        }
        let result = match export_bytes(doc, req).await {
            Ok(bytes) => crate::managed::save(app, doc, bytes, generation).await,
            Err(message) => Err(message),
        };
        doc.state.lock().unwrap().writing = false;
        result?;
        return Ok(b"true".to_vec());
    }
    let data: Value = serde_json::from_slice(req.body()).map_err(err)?;
    let result = match path {
        "/native/state" => {
            let generation = data["generation"].as_u64().ok_or("无效代次")?;
            let (opened, first) = {
                let mut s = doc.state.lock().unwrap();
                let first = !s.open && data["opened"] == true;
                if generation >= s.generation {
                    if data["dirty"] == true && !s.dirty {
                        s.dirty_since = now();
                    }
                    s.generation = generation;
                    s.dirty = data["dirty"] == true;
                    s.saving = data["saving"] == true;
                }
                s.open |= first;
                (s.open, first)
            };
            if let Some(id) = data["request"].as_str() {
                e.reply(&doc.label, id, json!(true));
            }
            if let Some(owner) = &doc.validator {
                if opened || data["failed"] == true {
                    let reply = if data["failed"] == true {
                        json!(data["message"].as_str().unwrap_or_default().chars().take(256).collect::<String>())
                    } else {
                        Value::Bool(true)
                    };
                    e.reply(owner, &doc.label, reply);
                }
            } else if data["failed"] == true {
                if e.managed {
                    e.send(if opened {
                        json!({"type":"CLOSED","document":doc.id,"reason":"interrupted"})
                    } else {
                        json!({"type":"OPEN_FAILED","id":doc.id,"code":"OPEN_FAILED",
                            "message":data["message"].as_str().filter(|m| m.chars().count() <= 256)})
                    })?;
                    e.forget(app, doc);
                    e.exit_if_idle(app);
                }
            } else if e.managed {
                if first {
                    e.send(json!({"type":"OPENED","id":doc.id,"readonly":doc.readonly}))?;
                }
                e.state_event(app, doc)?;
                crate::managed::schedule_autosave(app, doc);
            }
            Value::Null
        }
        "/native/validated" if doc.validator.is_some() => {
            e.reply(&doc.label, data["ticket"].as_str().ok_or("核验请求无效")?, json!(data["ok"] == true));
            Value::Null
        }
        "/native/about" if doc.validator.is_none() => {
            crate::ui::show_about(app).map_err(err)?;
            Value::Null
        }
        "/native/open" if doc.local.is_some() && doc.validator.is_none() => {
            crate::ui::open_files(app.clone(), vec![]);
            Value::Null
        }
        "/native/new" if !e.managed && doc.local.is_some() && doc.validator.is_none() => {
            let ext = data["ext"]
                .as_str()
                .filter(|s| matches!(*s, "docx" | "xlsx" | "pptx"))
                .ok_or("不支持的文档类型")?;
            crate::ui::new_file(app.clone(), ext.to_owned(), data["locale"] == "zh-CN");
            Value::Null
        }
        "/native/close" if doc.local.is_some() && doc.validator.is_none() => {
            doc.window(app)?.close().map_err(err)?;
            Value::Null
        }
        "/native/flush-result" => {
            e.reply(
                &doc.label,
                data["id"].as_str().unwrap_or(""),
                json!(data["clean"] == true),
            );
            Value::Null
        }
        "/native/clipboard" => crate::managed::clipboard(app, doc, &data).await?,
        "/native/activity" => {
            if e.managed
                && doc.validator.is_none()
                && doc.window(app)?.is_focused().unwrap_or(false)
            {
                let mut s = doc.state.lock().unwrap();
                let t = now();
                if s.allowed && !s.frozen && t.saturating_sub(s.last_activity) >= 1000 {
                    s.last_activity = t;
                    e.send(json!({"type":"ACTIVITY","document":doc.id}))?;
                }
            }
            Value::Null
        }
        _ => return Err("未知操作".into()),
    };
    Ok(result.to_string().into_bytes())
}
