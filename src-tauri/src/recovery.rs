//! Local files only. A draft lives alongside its original and never replaces it.
//! Holding its lock across atomic swaps prevents a second editor adopting a live draft.
use crate::{
    engine::{err, Result},
    file,
    ui::memory_budget,
};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAGIC: &[u8] = b"VaultOffice-Recovery\x01";
// SHA-256 of the original path, the last committed document and the draft.
const HEADER: usize = MAGIC.len() + 3 * 32;
const CHANGED: &str = "恢复文件已被替换或修改，已停止写入。";

pub struct Recovery {
    source: PathBuf,
    target: PathBuf,
    base: [u8; 32],
    current: Option<(File, [u8; 32])>,
}

fn open_file(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = options.open(path)?;
    let meta = f.metadata()?;
    #[cfg(windows)]
    let safe = {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    };
    #[cfg(unix)]
    let safe = {
        use std::os::unix::fs::MetadataExt;
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
    };
    if !safe || !meta.is_file() || file::version(&f)?.links != 1 {
        return Err(io::Error::other(CHANGED));
    }
    Ok(f)
}

// A document can have a narrower DACL than its directory. Copy it before
// writing any document bytes. tempfile creates files as 0600 on Unix.
#[cfg(windows)]
fn restrict(temp: &NamedTempFile, source: &Path) -> Result<()> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::{
        Security::{
            GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION,
            PROTECTED_DACL_SECURITY_INFORMATION,
        },
        Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, WRITE_DAC},
    };
    let original = File::open(source).map_err(err)?;
    let writer = File::options()
        .access_mode(WRITE_DAC | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(temp.path())
        .map_err(err)?;
    if file::version(&writer).map_err(err)? != file::version(temp.as_file()).map_err(err)? {
        return Err(CHANGED.into());
    }
    let mut size = 0;
    unsafe {
        GetKernelObjectSecurity(
            original.as_raw_handle(),
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut size,
        );
        let mut descriptor = vec![0u32; (size as usize).div_ceil(4)];
        let ptr = descriptor.as_mut_ptr().cast();
        if size == 0
            || GetKernelObjectSecurity(
                original.as_raw_handle(),
                DACL_SECURITY_INFORMATION,
                ptr,
                size,
                &mut size,
            ) == 0
            || SetKernelObjectSecurity(
                writer.as_raw_handle(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr,
            ) == 0
        {
            return Err(err(io::Error::last_os_error()));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn hide(file: &File) -> Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, SetFileInformationByHandle, FILE_ATTRIBUTE_HIDDEN,
        FILE_ATTRIBUTE_NOT_CONTENT_INDEXED, FILE_BASIC_INFO,
    };
    let attrs = FILE_BASIC_INFO {
        FileAttributes: FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED,
        ..Default::default()
    };
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw const attrs).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(())
}

impl Recovery {
    pub(crate) fn new(path: &Path, bytes: &[u8]) -> Result<Self> {
        let source = path.canonicalize().map_err(err)?;
        let key = file::digest(source.as_os_str().as_encoded_bytes());
        let target = source.with_file_name(format!(".vaultoffice-{}.recovery", &key[..32]));
        Ok(Self {
            source,
            target,
            base: Sha256::digest(bytes).into(),
            current: None,
        })
    }

    fn pending(&mut self) -> Result<Option<(Vec<u8>, bool)>> {
        let mut draft = match open_file(&self.target) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            result => result.map_err(err)?,
        };
        draft.try_lock().map_err(err)?;
        let mut header = [0u8; HEADER];
        draft.read_exact(&mut header).map_err(err)?;
        let body = header.strip_prefix(MAGIC).ok_or(CHANGED)?;
        let source = Sha256::digest(self.source.as_os_str().as_encoded_bytes());
        if source.as_slice() != &body[..32] {
            return Err(CHANGED.into());
        }
        let mut bytes = vec![];
        let budget = memory_budget();
        (&mut draft)
            .take(budget + 1)
            .read_to_end(&mut bytes)
            .map_err(err)?;
        if bytes.len() as u64 > budget || Sha256::digest(&bytes).as_slice() != &body[64..] {
            return Err(CHANGED.into());
        }
        file::validate(&bytes, &self.source.to_string_lossy())?;
        self.current = Some((
            draft,
            Sha256::new()
                .chain_update(header)
                .chain_update(&bytes)
                .finalize()
                .into(),
        ));
        Ok(Some((bytes, body[32..64] != self.base)))
    }

    fn verify(&mut self) -> Result<()> {
        let Some((current, digest)) = self.current.as_mut() else {
            return Ok(());
        };
        current.rewind().map_err(err)?;
        let mut hash = Sha256::new();
        io::copy(current, &mut hash).map_err(err)?;
        let target = open_file(&self.target).map_err(err)?;
        if hash.finalize().as_slice() != digest
            || file::version(&target).map_err(err)? != file::version(current).map_err(err)?
        {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        file::validate(bytes, &self.source.to_string_lossy())?;
        let mut temp = NamedTempFile::new_in(self.source.parent().ok_or(CHANGED)?).map_err(err)?;
        #[cfg(windows)]
        restrict(&temp, &self.source)?;
        let mut header = MAGIC.to_vec();
        header.extend(Sha256::digest(self.source.as_os_str().as_encoded_bytes()));
        header.extend(self.base);
        header.extend(Sha256::digest(bytes));
        temp.write_all(&header).map_err(err)?;
        temp.write_all(bytes).map_err(err)?;
        temp.as_file().sync_all().map_err(err)?;
        temp.as_file().try_lock().map_err(err)?;
        let digest = Sha256::new()
            .chain_update(header)
            .chain_update(bytes)
            .finalize()
            .into();
        self.verify()?;
        if file::version(&open_file(temp.path()).map_err(err)?).map_err(err)?
            != file::version(temp.as_file()).map_err(err)?
        {
            return Err(CHANGED.into());
        }
        let new = if self.current.is_none() {
            temp.persist_noclobber(&self.target).map_err(err)?
        } else {
            // On Windows std::fs::rename also handles an open destination
            // shared for deletion. Keep the old lock until the swap succeeds.
            fs::rename(temp.path(), &self.target).map_err(err)?;
            temp.disable_cleanup(true);
            temp.into_file()
        };
        self.current = Some((new, digest));
        #[cfg(windows)]
        hide(&self.current.as_ref().unwrap().0)?;
        Ok(())
    }

    pub fn discard(&mut self) -> Result<()> {
        if self.current.is_some() {
            self.verify()?;
            fs::remove_file(&self.target).map_err(err)?;
            self.current = None;
        }
        Ok(())
    }

    pub fn saved(&mut self, bytes: &[u8]) -> Result<()> {
        self.base = Sha256::digest(bytes).into();
        self.discard()
    }
}

fn save_conflict(source: &Path, data: &[u8]) -> Result<bool> {
    let ext = source.extension().and_then(|s| s.to_str()).ok_or(CHANGED)?;
    let stem = source.file_stem().and_then(|s| s.to_str()).ok_or(CHANGED)?;
    let Some(mut path) = rfd::FileDialog::new()
        .set_title("将草稿另存为新文件")
        .add_filter(ext.to_ascii_uppercase(), &[ext])
        .set_file_name(format!("{stem} - 恢复.{ext}"))
        .save_file()
    else {
        return Ok(false);
    };
    if path.extension().is_none() {
        path.set_extension(ext);
    }
    if !path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(ext))
    {
        return Err("请选择相同的文档格式。".into());
    }
    file::create_new(&path, data)?;
    Ok(true)
}

/// Called only by the normal local-file open path, never by a managed document
/// or the hidden validation window. Returning None keeps the original usable.
pub fn open(path: &Path, bytes: &[u8]) -> Result<(Option<Recovery>, Option<Vec<u8>>)> {
    if !matches!(
        file::ext(&path.to_string_lossy()).as_str(),
        "docx" | "xlsx" | "pptx" | "csv"
    ) {
        return Ok((None, None));
    }
    let mut rec = Recovery::new(path, bytes)?;
    let (data, conflict) = match rec.pending() {
        Ok(Some(pending)) => pending,
        Ok(None) => return Ok((Some(rec), None)),
        // An active writer, unknown file, or damaged draft is left untouched.
        Err(_) => return Ok((None, None)),
    };
    let (action, text) = if conflict {
        ("另存草稿", "原件已经改变。选择“是”将草稿另存为新文件。")
    } else {
        (
            "恢复草稿",
            "选择“是”恢复未保存的修改，手动保存前原件保持不变。",
        )
    };
    let choice = rfd::MessageDialog::new()
        .set_title("VaultOffice · 文档恢复")
        .set_description(format!(
            "{} 有恢复草稿。{text}选择“否”放弃草稿，取消则保留草稿并打开原件。",
            path.file_name().unwrap_or_default().to_string_lossy()
        ))
        .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            action.into(),
            "放弃草稿".into(),
            "保留草稿".into(),
        ))
        .show();
    match choice.to_string().as_str() {
        "Yes" | "恢复草稿" | "另存草稿" => {
            if !conflict {
                return Ok((Some(rec), Some(data)));
            }
            match save_conflict(&rec.source, &data) {
                Ok(true) => {}
                Ok(false) => return Ok((None, None)),
                Err(message) => {
                    rfd::MessageDialog::new()
                        .set_title("未能另存，恢复草稿已保留")
                        .set_description(message)
                        .show();
                    return Ok((None, None));
                }
            }
        }
        "No" | "放弃草稿" => {}
        _ => return Ok((None, None)),
    }
    if let Err(message) = rec.discard() {
        rfd::MessageDialog::new()
            .set_title("无法清理恢复草稿")
            .set_description(message)
            .show();
        return Ok((None, None));
    }
    Ok((Some(rec), None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_reopen_save_and_exclusive_owner() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("工作.csv");
        fs::write(&path, b"initial").unwrap();
        let (Some(mut rec), None) = open(&path, b"initial").unwrap() else {
            panic!()
        };
        assert!(!rec.target.exists());
        rec.write(b"draft 1").unwrap();
        assert!(Recovery::new(&path, b"initial").unwrap().pending().is_err());
        rec.write(b"draft 2").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"initial");
        drop(rec);
        let mut reopened = Recovery::new(&path, b"initial").unwrap();
        assert_eq!(
            reopened.pending().unwrap(),
            Some((b"draft 2".to_vec(), false))
        );
        fs::write(&path, b"manual").unwrap();
        reopened.saved(b"manual").unwrap();
        assert!(!reopened.target.exists());
        reopened.write(b"draft 3").unwrap();
        drop(reopened);
        let mut again = Recovery::new(&path, b"external").unwrap();
        assert_eq!(again.pending().unwrap(), Some((b"draft 3".to_vec(), true)));
        again.discard().unwrap();
        assert!(!again.target.exists());
    }

    #[test]
    fn conversion_does_not_adopt_an_older_draft_at_the_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("copy.docx");
        let bytes = crate::templates::blank("docx", false).unwrap();
        fs::write(&path, &bytes).unwrap();
        let mut previous = Recovery::new(&path, &bytes).unwrap();
        previous.write(&bytes).unwrap();
        fs::rename(&path, dir.path().join("moved.docx")).unwrap();
        let legacy = dir.path().join("legacy.doc");
        fs::write(&legacy, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).unwrap();
        let (mut local, _, _) = file::Local::read(&legacy, Some(path.clone())).unwrap();
        local.finish_conversion(&bytes).unwrap();
        let fresh = local.recovery.as_mut().unwrap();
        assert!(fresh.current.is_none());
        assert!(fresh.write(&bytes).is_err());
        previous.verify().unwrap();
        previous.discard().unwrap();
        fresh.write(&bytes).unwrap();
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn reject_corrupted_draft_and_keep_it_for_manual_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.csv");
        fs::write(&path, b"base").unwrap();
        let mut rec = Recovery::new(&path, b"base").unwrap();
        rec.write(b"draft").unwrap();
        let target = rec.target.clone();
        drop(rec);
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN;
            assert_ne!(
                target.metadata().unwrap().file_attributes() & FILE_ATTRIBUTE_HIDDEN,
                0
            );
        }
        let mut f = File::options().write(true).open(&target).unwrap();
        f.seek(io::SeekFrom::Start(HEADER as u64)).unwrap();
        f.write_all(b"x").unwrap();
        drop(f);
        let (rec, data) = open(&path, b"base").unwrap();
        assert!(rec.is_none() && data.is_none() && target.exists());
        assert_eq!(fs::read(&path).unwrap(), b"base");
    }

    #[test]
    fn unknown_file_replaced_draft_and_hard_links_are_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.csv");
        fs::write(&path, b"base").unwrap();
        let mut rec = Recovery::new(&path, b"base").unwrap();
        fs::write(&rec.target, b"unknown").unwrap();
        assert!(rec.pending().is_err());
        assert!(rec.write(b"draft").is_err());
        assert_eq!(fs::read(&rec.target).unwrap(), b"unknown");
        fs::remove_file(&rec.target).unwrap();
        rec.write(b"autosaved").unwrap();
        fs::rename(&rec.target, dir.path().join("before")).unwrap();
        fs::hard_link(&path, &rec.target).unwrap();
        assert!(rec.discard().is_err());
        assert!(rec.write(b"edited").is_err());
        assert_eq!(fs::read(&rec.target).unwrap(), b"base");
        assert_eq!(fs::read(&path).unwrap(), b"base");
        assert!(open(&dir.path().join("file.pdf"), b"").unwrap().0.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn reject_symlinks_and_create_private_drafts() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.csv");
        fs::write(&path, b"base").unwrap();
        let mut rec = Recovery::new(&path, b"base").unwrap();
        symlink(&path, &rec.target).unwrap();
        assert!(rec.pending().is_err());
        assert!(rec.write(b"draft").is_err());
        fs::remove_file(&rec.target).unwrap();
        rec.write(b"draft").unwrap();
        assert_eq!(rec.target.metadata().unwrap().mode() & 0o077, 0);
    }
}
