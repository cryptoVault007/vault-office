use crate::engine::{Document, Engine};
use serde_json::json;
use std::{mem::size_of, sync::Arc};
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessFailedEventHandler};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_COLOR_DEFAULT, DWMWA_TEXT_COLOR,
    },
    System::RemoteDesktop::{WTSRegisterSessionNotification, WTSUnRegisterSessionNotification},
    UI::{
        Accessibility::{HIGHCONTRASTW, HCF_HIGHCONTRASTON},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

unsafe fn set_caption_colors(hwnd: HWND, app: &AppHandle) {
    let mut contrast = HIGHCONTRASTW::default();
    contrast.cbSize = size_of::<HIGHCONTRASTW>() as u32;
    let queried = SystemParametersInfoW(
        SPI_GETHIGHCONTRAST, contrast.cbSize, (&raw mut contrast).cast(), 0,
    );
    let use_palette = queried != 0 && contrast.dwFlags & HCF_HIGHCONTRASTON == 0;
    let theme = *app.state::<Engine>().theme.lock().unwrap();
    // COLORREF stores red in the low byte. Give high contrast its system palette.
    let (background, text) = match (use_palette, theme) {
        (true, Some(tauri::Theme::Light)) => (0xf3f3f3, 0x202020),
        (true, Some(tauri::Theme::Dark)) => (0x4a3838, 0xfafafa),
        _ => (DWMWA_COLOR_DEFAULT, DWMWA_COLOR_DEFAULT),
    };
    // Older Windows versions retain the native theme applied by Tauri.
    for (attribute, color) in [(DWMWA_CAPTION_COLOR, background), (DWMWA_TEXT_COLOR, text)] {
        DwmSetWindowAttribute(hwnd, attribute as u32, (&raw const color).cast(), size_of::<u32>() as u32);
    }
}

pub fn refresh_caption(win: &WebviewWindow) {
    let window = win.clone();
    let _ = win.run_on_main_thread(move || {
        if let Ok(hwnd) = window.hwnd() {
            unsafe { set_caption_colors(hwnd.0 as HWND, window.app_handle()) };
        }
    });
}

unsafe extern "system" fn session_event(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    if msg == WM_SETTINGCHANGE {
        set_caption_colors(hwnd, &*(data as *const AppHandle));
    }
    if msg == WM_WTSSESSION_CHANGE && w == WTS_SESSION_LOCK as usize
        || msg == WM_POWERBROADCAST && w == PBT_APMSUSPEND as usize
    {
        // 锁屏和休眠由宿主先完成锁定保存，再发送撤权。这里不提前结束会话。
        let _ = data;
    }
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(session_event), id);
        WTSUnRegisterSessionNotification(hwnd);
        drop(Box::from_raw(data as *mut AppHandle));
    }
    DefSubclassProc(hwnd, msg, w, l)
}

pub fn watch(win: &WebviewWindow, doc: Arc<Document>) -> Result<(), String> {
    let app = win.app_handle().clone();
    let hwnd = win.hwnd().map_err(|e| e.to_string())?.0 as usize;
    win.with_webview(move |view| unsafe {
        let hwnd=hwnd as HWND;
        set_caption_colors(hwnd, &app);
        let owned=Box::into_raw(Box::new(app.clone()));
        if SetWindowSubclass(hwnd,Some(session_event),1,owned as usize)!=0 {
            WTSRegisterSessionNotification(hwnd,0);
        }else{drop(Box::from_raw(owned));}
        if let Ok(webview)=view.controller().CoreWebView2(){
            let handler=ProcessFailedEventHandler::create(Box::new(move |_,args|{
                if let Some(args)=args {
                    let mut kind=COREWEBVIEW2_PROCESS_FAILED_KIND::default();args.ProcessFailedKind(&mut kind)?;
                    if matches!(kind, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED |
                        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED | COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED) {
                        let app=app.clone();let doc=doc.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let e=app.state::<Engine>();
                            if e.doc(&doc.label).is_err(){return;}
                            let msg=if let Some(owner)=&doc.validator{
                                e.reply(owner,&doc.label,json!(false));None
                            }else if doc.state.lock().unwrap().open{
                                Some(json!({"type":"CLOSED","document":doc.id,"reason":"interrupted"}))
                            }else{Some(json!({"type":"OPEN_FAILED","id":doc.id,"code":"OPEN_FAILED"}))};
                            e.forget(&app,&doc);if let Some(m)=msg{let _=e.send(m);}e.exit_if_idle(&app);
                        });
                    }
                }
                Ok(())
            }));
            let mut token=0;let _=webview.add_ProcessFailed(&handler,&mut token);
        }
    }).map_err(|e|e.to_string())
}
