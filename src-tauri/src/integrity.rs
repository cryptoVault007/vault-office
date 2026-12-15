use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
};

static HELD: Mutex<Vec<File>> = Mutex::new(Vec::new());
pub static KERNEL: Mutex<String> = Mutex::new(String::new());
const COMPONENT: &str = "COMPONENT_INTEGRITY";

pub fn restrict_dlls() -> io::Result<()> {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::LibraryLoader::{SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32};
        if SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn open_locked(path: &Path) -> io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};
        options.share_mode(FILE_SHARE_READ).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT};
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 ||
            info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.nNumberOfLinks != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(file)
}

fn checked_file(path: &Path, expected: &serde_json::Value) -> io::Result<File> {
    let mut file = open_locked(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 { break; }
        hash.update(&buf[..n]);
    }
    if expected.as_str() != Some(hex::encode(hash.finalize()).as_str()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(file)
}

pub fn prepare_managed() -> Result<(PathBuf, crate::archive::Archive), &'static str> {
    let (profile, _) = crate::wire::receive(&mut std::io::stdin().lock()).map_err(|_| COMPONENT)?;
    let path = PathBuf::from(profile["path"].as_str().ok_or(COMPONENT)?);
    if profile["type"] != "PROFILE" || !path.is_absolute() || !path.is_dir() ||
        std::fs::canonicalize(&path).map_err(|_| COMPONENT)? != std::env::current_dir().and_then(std::fs::canonicalize).map_err(|_| COMPONENT)? {
        return Err(COMPONENT);
    }
    let expected = &profile["digests"];
    let exe = std::env::current_exe().map_err(|_| COMPONENT)?;
    let dir = exe.parent().ok_or(COMPONENT)?;
    #[cfg(target_os = "macos")]
    let resources = dir.join("../Resources");
    #[cfg(not(target_os = "macos"))]
    let resources = dir.join("resources");
    let binary = checked_file(&exe, &expected["exe"]).map_err(|_| COMPONENT)?;
    let component = checked_file(&resources.join("component.json"), &expected["component"]).map_err(|_| COMPONENT)?;
    let info: serde_json::Value = serde_json::from_reader(&component).map_err(|_| COMPONENT)?;
    let kernel = checked_file(&resources.join("office.asar"), &expected["kernel"]).map_err(|_| COMPONENT)?;
    if info["kernelSha256"] != expected["kernel"] {
        return Err(COMPONENT);
    }
    #[cfg(windows)]
    {
        if dir.join("WebView2Loader.dll").exists() || resources.join("WebView2Loader.dll").exists() {
            return Err(COMPONENT);
        }
        check_webview2(info["minWebView2Version"].as_str().ok_or(COMPONENT)?)?;
    }
    let archive = crate::archive::Archive::from_file(kernel).map_err(|_| COMPONENT)?;
    *HELD.lock().unwrap() = vec![binary, component];
    *KERNEL.lock().unwrap() = expected["kernel"].as_str().ok_or(COMPONENT)?.to_owned();
    Ok((path, archive))
}

#[cfg(windows)]
fn check_webview2(minimum: &str) -> Result<(), &'static str> {
    for name in [
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
    ] {
        if std::env::var_os(name).is_some() {
            return Err("WEBVIEW2_OVERRIDE");
        }
    }
    reject_policy()?;
    let min = version(minimum).ok_or(COMPONENT)?;
    let folder = installed_webview2(min).ok_or("WEBVIEW2_RUNTIME")?;
    // Wry creates the WebView2 environment with a null folder argument. Pin the
    // validated Evergreen directory in this process before Tauri creates any view.
    std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", folder);
    Ok(())
}

#[cfg(windows)]
fn version(text: &str) -> Option<[u32; 4]> {
    let mut numbers = [0; 4];
    let mut parts = text.split('.');
    for value in &mut numbers {
        let part = parts.next()?;
        if !part.bytes().all(|c| c.is_ascii_digit()) { return None; }
        *value = part.parse().ok()?;
    }
    parts.next().is_none().then_some(numbers)
}

#[cfg(windows)]
fn known_root(id: u32) -> Option<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr::null_mut};
    use windows_sys::Win32::UI::Shell::SHGetFolderPathW;
    let mut folder = [0u16; 260];
    if unsafe { SHGetFolderPathW(null_mut(), id as i32, null_mut(), 0, folder.as_mut_ptr()) } != 0 {
        return None;
    }
    let len = folder.iter().position(|&c| c == 0)?;
    Some(PathBuf::from(OsString::from_wide(&folder[..len])))
}

#[cfg(windows)]
fn installed_webview2(minimum: [u32; 4]) -> Option<PathBuf> {
    use windows_sys::Win32::UI::Shell::{CSIDL_LOCAL_APPDATA, CSIDL_PROGRAM_FILESX86};
    use webview2_com::{CoTaskMemPWSTR, take_pwstr, Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString};
    for root in [CSIDL_PROGRAM_FILESX86, CSIDL_LOCAL_APPDATA].into_iter().filter_map(known_root) {
        let app = root.join(r"Microsoft\EdgeWebView\Application");
        let Ok(entries) = app.read_dir() else { continue };
        let mut versions: Vec<_> = entries.flatten().filter_map(|entry| {
            let v = version(entry.file_name().to_str()?)?;
            (v >= minimum).then_some((v, entry.path()))
        }).collect();
        versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        for (v, folder) in versions {
            let exe = folder.join("msedgewebview2.exe");
            if !plain_path(&root, &exe) || !microsoft_signed(&exe) { continue; }
            let Some(text) = folder.to_str() else { continue };
            let input = CoTaskMemPWSTR::from(text);
            let mut actual = Default::default();
            if unsafe { GetAvailableCoreWebView2BrowserVersionString(*input.as_ref().as_pcwstr(), &mut actual) }.is_ok()
                && version(&take_pwstr(actual)) == Some(v) {
                return Some(folder);
            }
        }
    }
    None
}

#[cfg(windows)]
fn plain_path(root: &Path, path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    path.starts_with(root) && path.ancestors().take_while(|p| *p != root).all(|p| {
        p.symlink_metadata().is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0)
    })
}

#[cfg(windows)]
fn microsoft_signed(path: &Path) -> bool {
    use std::{mem::size_of, os::windows::ffi::OsStrExt, ptr::{null, null_mut}};
    use windows_sys::Win32::Security::{
        Cryptography::{CertGetNameStringW, CERT_NAME_SIMPLE_DISPLAY_TYPE}, WinTrust::*,
    };
    let wide: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: wide.as_ptr(), ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32, dwUIChoice: WTD_UI_NONE,
        dwUnionChoice: WTD_CHOICE_FILE, Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY, dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL, ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    unsafe {
        let trusted = WinVerifyTrustEx(null_mut(), &mut action, &mut data) == 0;
        let matched = trusted && !data.hWVTStateData.is_null() && (|| {
            let provider = WTHelperProvDataFromStateData(data.hWVTStateData).as_mut()?;
            let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0).as_mut()?;
            let cert = WTHelperGetProvCertFromChain(signer, 0).as_ref()?;
            let mut name = [0u16; 128];
            let len = CertGetNameStringW(cert.pCert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, null(), name.as_mut_ptr(), name.len() as u32);
            Some(len > 1 && String::from_utf16_lossy(&name[..(len as usize - 1)]) == "Microsoft Corporation")
        })() == Some(true);
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrustEx(null_mut(), &mut action, &mut data);
        matched
    }
}

#[cfg(windows)]
fn reject_policy() -> Result<(), &'static str> {
    use std::ptr::null_mut;
    use windows_sys::Win32::{Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND}, System::Registry::*};
    let base = r"Software\Policies\Microsoft\Edge\WebView2";
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [RRF_SUBKEY_WOW6432KEY, RRF_SUBKEY_WOW6464KEY] {
            let check = |sub: &str, name: &str| {
                let key: Vec<_> = sub.encode_utf16().chain(Some(0)).collect();
                let value: Vec<_> = name.encode_utf16().chain(Some(0)).collect();
                let status = unsafe { RegGetValueW(hive, key.as_ptr(), value.as_ptr(), RRF_RT_ANY | view, null_mut(), null_mut(), null_mut()) };
                if matches!(status, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) { Ok(()) } else { Err("WEBVIEW2_OVERRIDE") }
            };
            for name in ["BrowserExecutableFolder", "AdditionalBrowserArguments", "UserDataFolder", "ReleaseChannelPreference"] {
                check(base, name)?;
                for app in ["org.vaultoffice.editor", "VaultOffice.exe", "vault-office.exe", "*", ""] {
                    check(&format!(r"{base}\{name}"), app)?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_locked_file_and_returns_it_at_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("component.json");
        std::fs::write(&path, b"{}").unwrap();
        assert!(checked_file(&path, &serde_json::Value::Null).is_err());
        let digest = serde_json::json!(crate::file::digest(b"{}"));
        let mut locked = checked_file(&path, &digest).unwrap();
        let mut bytes = Vec::new();
        locked.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"{}");
        #[cfg(windows)]
        assert!(std::fs::OpenOptions::new().write(true).open(&path).is_err());
        drop(locked);
        std::fs::write(&path, b"[]").unwrap();
        assert!(checked_file(&path, &digest).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_non_evergreen_version_names() {
        for value in ["", "100", "1.2.3.4.5", "122.0.1.beta", "-1.0.0.1", "123.0.4.0 dev"] {
            assert!(version(value).is_none());
        }
        assert!(version("109.0.1518.78") > version("109.0.1518.77"));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires an installed Evergreen runtime without policy overrides"]
    fn installed_evergreen_is_signed_and_reports_the_expected_version() {
        reject_policy().unwrap();
        assert!(installed_webview2([u32::MAX;4]).is_none());
        let root = installed_webview2([109,0,1518,78]).expect("no validated Evergreen runtime");
        assert!(root.join("msedgewebview2.exe").is_file());
    }
}
