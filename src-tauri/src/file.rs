use encoding_rs::{Encoding, GB18030, GBK, WINDOWS_1252};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

pub fn ext(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}
pub fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

const UTF8_BOM: &[u8] = b"\xef\xbb\xbf";

pub enum CsvEncoding {
    Utf8,
    Utf8Bom,
    Legacy(&'static Encoding),
    InvalidUtf8Bom,
}

impl CsvEncoding {
    pub fn detect(bytes: &[u8]) -> Self {
        if let Some(text) = bytes.strip_prefix(UTF8_BOM) {
            return if std::str::from_utf8(text).is_ok() {
                Self::Utf8Bom
            } else {
                Self::InvalidUtf8Bom
            };
        }
        if std::str::from_utf8(bytes).is_ok() {
            return Self::Utf8;
        }
        // Match the SDK's strict UTF-8, GB18030, then Windows-1252 decoding.
        if GB18030
            .decode_without_bom_handling_and_without_replacement(bytes)
            .is_none()
        {
            return Self::Legacy(WINDOWS_1252);
        }
        // Only four-byte sequences distinguish GB18030 from ordinary GBK.
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] > 0x80 {
                i += 1;
                if bytes.get(i).is_some_and(u8::is_ascii_digit) {
                    return Self::Legacy(GB18030);
                }
            }
            i += 1;
        }
        Self::Legacy(GBK)
    }

    pub fn encode(&self, utf8: Vec<u8>) -> Result<Vec<u8>, String> {
        let text = std::str::from_utf8(&utf8).map_err(|_| "导出的 CSV 不是有效的 UTF-8 文本")?;
        match self {
            Self::Utf8 => Ok(utf8),
            Self::Utf8Bom => Ok([UTF8_BOM, &utf8].concat()),
            Self::Legacy(encoding) => {
                let (bytes, _, failed) = encoding.encode(text);
                if failed {
                    return Err(format!(
                        "原 CSV 的 {} 编码无法保存部分字符",
                        encoding.name()
                    ));
                }
                Ok(bytes.into_owned())
            }
            Self::InvalidUtf8Bom => Err("原 CSV 的 UTF-8 字节无效，无法无损保存".into()),
        }
    }
}

fn validate_content_types(reader: impl Read, size: u64, kind: &str, no_bin: bool) -> Result<(), String> {
    let expected = format!("application/vnd.openxmlformats-officedocument.{kind}.main+xml");
    let mut stream = reader.take(size.saturating_add(1));
    // SheetJS also declares an XLSB default in plain XLSX files. Ignore only
    // that unused declaration, then run the same checks on the remaining XML.
    if no_bin && kind == "spreadsheetml.sheet" && size <= 1024 * 1024 {
        let mut xml = String::new();
        stream.read_to_string(&mut xml).map_err(|_| "无法读取文档类型声明")?;
        if xml.len() as u64 != size {
            return Err("文档类型声明实际大小与 ZIP 声明不符".into());
        }
        const BINARY: &str = "application/vnd.ms-excel.sheet.binary.macroEnabled.main";
        if xml.contains(BINARY) {
            let types = roxmltree::Document::parse(&xml).map_err(|_| "文档类型声明无效")?;
            let ns = "http://schemas.openxmlformats.org/package/2006/content-types";
            let root = types.root_element();
            if root.has_tag_name((ns, "Types")) && root.children().any(|n|
                n.has_tag_name((ns, "Override")) && n.attribute("PartName") == Some("/xl/workbook.xml")
                    && n.attribute("ContentType") == Some(expected.as_str()))
            {
                let unused = root.children().find(|n| n.has_tag_name((ns, "Default"))
                    && n.attribute("Extension") == Some("bin") && n.attribute("ContentType") == Some(BINARY));
                if let Some(range) = unused.and_then(|n| n.attribute_node("ContentType")).map(|a| a.range_value()) {
                    xml.replace_range(range, "");
                }
            }
        }
        return validate_content_types(xml.as_bytes(), xml.len() as u64, kind, false);
    }
    let mut buffer = [0u8; 16 * 1024];
    let mut carried = 0;
    let mut actual = 0u64;
    let mut found = false;
    loop {
        let count = stream
            .read(&mut buffer[carried..])
            .map_err(|_| "无法解压文档类型声明")?;
        actual += count as u64;
        if actual > size || (count == 0 && actual != size) {
            return Err("文档类型声明实际大小与 ZIP 声明不符".into());
        }
        let end = carried + count;
        let text = match std::str::from_utf8(&buffer[..end]) {
            Ok(s) => s,
            Err(e) if count > 0 && e.error_len().is_none() => {
                std::str::from_utf8(&buffer[..e.valid_up_to()])
                    .map_err(|_| "文档类型声明编码无效")?
            }
            Err(_) => return Err("文档类型声明编码无效".into()),
        };
        found |= text.contains(expected.as_str());
        let lower = text.to_ascii_lowercase();
        if ["macroenabled", "vbaproject", "macrosheet", "activex"]
            .iter()
            .any(|v| lower.contains(v))
        {
            return Err("文档包含不支持的活动内容".into());
        }
        if count == 0 {
            return if found {
                Ok(())
            } else {
                Err("文档类型与扩展名不匹配".into())
            };
        }
        // Keep enough original text for the longest marker, plus any incomplete UTF-8 sequence.
        let mut start = text.len().saturating_sub(expected.len() - 1);
        while !text.is_char_boundary(start) {
            start -= 1;
        }
        buffer.copy_within(start..end, 0);
        carried = end - start;
    }
}

pub fn validate(bytes: &[u8], name: &str) -> Result<(), String> {
    validate_with_budget(bytes, name, crate::ui::memory_budget(), false)
}

pub fn validate_for_open(bytes: &[u8], name: &str) -> Result<(), String> {
    validate_with_budget(bytes, name, crate::ui::memory_budget(), true)
}

fn streamable_sheet(name: &str, size: u64) -> bool {
    size >= 16 << 20 && name.strip_prefix("xl/worksheets/")
        .is_some_and(|part| part.ends_with(".xml") && !part.contains('/'))
}

fn check_budget(total: u64, budget: u64) -> Result<(), String> {
    if total > budget {
        return Err(format!(
            "文档累计解压大小已达 {total} 字节，超过本次可用大小限制（约 {} MiB）",
            budget >> 20
        ));
    }
    Ok(())
}

fn validate_with_budget(bytes: &[u8], name: &str, budget: u64, opening: bool) -> Result<(), String> {
    let extension = ext(name);
    if bytes.is_empty() && matches!(extension.as_str(), "docx" | "xlsx" | "pptx") {
        return Err("Office 文档为空".into());
    }
    let (root, kind) = match extension.as_str() {
        "csv" => {
            return if bytes
                .iter()
                .any(|&b| b.is_ascii_control() && !matches!(b, b'\t' | b'\n' | b'\r'))
            {
                Err("CSV 含有不支持的控制字符".into())
            } else {
                Ok(())
            };
        }
        "pdf" => {
            return if bytes[..bytes.len().min(1024)]
                .windows(5)
                .any(|p| p == b"%PDF-")
            {
                Ok(())
            } else {
                Err("PDF 文件头无效".into())
            }
        }
        "docx" => ("word/document.xml", "wordprocessingml.document"),
        "xlsx" => ("xl/workbook.xml", "spreadsheetml.sheet"),
        "pptx" => ("ppt/presentation.xml", "presentationml.presentation"),
        _ => return Err("支持 DOCX、XLSX、CSV、PPTX 和 PDF".into()),
    };
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "无法读取文档")?;
    if zip.len() > 20000 {
        return Err("文档项目过多".into());
    }
    let stream = opening && extension == "xlsx" && bytes.len() as u64 <= budget;
    let no_bin = extension == "xlsx" && !zip.file_names().any(|name|
        name.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("bin")));
    let limit = if stream { budget.max(1 << 30) } else { budget };
    let mut total = 0u64;
    let mut ordinary = 0u64;
    let (mut has_root, mut declared) = (false, false);
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|_| "无法解析文档项目")?;
        let size = entry.size();
        total = total.saturating_add(size);
        check_budget(total, limit)?;
        if stream && !streamable_sheet(entry.name(), size) {
            ordinary = ordinary.saturating_add(size);
            check_budget(ordinary, budget)?;
        }
        let name = entry.name().to_ascii_lowercase();
        if entry.encrypted()
            || name.split('/').any(|p| {
                matches!(
                    p,
                    "vbaproject.bin"
                        | "vbadata.xml"
                        | "activex"
                        | "macrosheets"
                        | "intlmacrosheets"
                )
            })
        {
            return Err("文档包含不支持的内容".into());
        }
        has_root |= entry.name() == root;
        if entry.name() == "[Content_Types].xml" {
            if declared {
                return Err("文档类型声明重复".into());
            }
            validate_content_types(&mut entry, size, kind, no_bin)?;
            declared = true;
        }
    }
    if has_root && declared {
        Ok(())
    } else {
        Err("文档类型与扩展名不匹配".into())
    }
}

// Supply an equivalent sparse workbook to x2t. The original ZIP remains the
// source for local identity checks, read-only Save As and container revisions.
pub fn workbook_for_editor(bytes: &[u8]) -> Result<Vec<u8>, String> {
    use std::io::BufReader;
    use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(crate::engine::err)?;
    let mut replacements = std::collections::BTreeMap::new();
    let budget = crate::ui::memory_budget();
    let mut output_size = 0u64;
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(crate::engine::err)?;
        let size = entry.size();
        if streamable_sheet(entry.name(), size) {
            if let Some(xml) = crate::sheet_tail::compact(BufReader::with_capacity(64 << 10, entry), size)? {
                output_size = output_size.saturating_add(xml.len() as u64);
                check_budget(output_size, budget)?;
                replacements.insert(index, xml);
                continue;
            }
        }
        output_size = output_size.saturating_add(size);
        check_budget(output_size, budget)?;
    }
    if replacements.is_empty() {
        return Ok(bytes.to_vec());
    }
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(crate::engine::err)?;
        if let Some(xml) = replacements.remove(&index) {
            writer.start_file(entry.name(), options).map_err(crate::engine::err)?;
            writer.write_all(&xml).map_err(crate::engine::err)?;
        } else {
            writer.raw_copy_file(entry).map_err(crate::engine::err)?;
        }
    }
    let result = writer.finish().map_err(crate::engine::err)?.into_inner();
    validate(&result, "workbook.xlsx")?;
    Ok(result)
}

#[derive(PartialEq)]
pub(crate) struct Version {
    volume: u64,
    id: u64,
    len: u64,
    modified: SystemTime,
    pub(crate) links: u64,
}

pub(crate) fn version(file: &File) -> std::io::Result<Version> {
    let meta = file.metadata()?;
    #[cfg(windows)]
    let (volume, id, links) = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        (
            info.dwVolumeSerialNumber as u64,
            ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
            info.nNumberOfLinks as u64,
        )
    };
    #[cfg(unix)]
    let (volume, id, links) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino(), meta.nlink())
    };
    Ok(Version {
        volume,
        id,
        links,
        len: meta.len(),
        modified: meta.modified()?,
    })
}

pub struct Local {
    selected: PathBuf,
    path: PathBuf,
    original: Version,
    hash: String,
    pub readonly: bool,
    pub conversion: Option<(String, PathBuf)>,
    pub recovery: Option<crate::recovery::Recovery>,
    pub restored: bool,
}

impl Local {
    pub fn directory(&self) -> &Path {
        self.path.parent().expect("opened local file has a parent")
    }

    pub(crate) fn check_copy_target(&self, target: &Path) -> Result<Option<Version>, String> {
        let same_path = target == self.path || target == self.selected
            || target.canonicalize().is_ok_and(|p| p == self.path);
        let existing = match File::open(target) {
            Ok(f) => Some(version(&f).map_err(|e| e.to_string())?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let same_file = existing.as_ref().is_some_and(|v| (v.volume, v.id) == (self.original.volume, self.original.id));
        if same_path || same_file {
            return Err("请选择与当前文档不同的文件名或位置。".into());
        }
        Ok(existing)
    }

    pub(crate) fn save_copy(&self, target: &Path, bytes: &[u8], existing: Option<Version>) -> Result<(), String> {
        let mut temp = tempfile::NamedTempFile::new_in(target.parent().ok_or("无效的目标位置")?)
            .map_err(|e| e.to_string())?;
        temp.write_all(bytes).map_err(|e| e.to_string())?;
        if let Some(expected) = existing {
            let f = File::open(target).map_err(|e| e.to_string())?;
            let permissions = f.metadata().map_err(|e| e.to_string())?.permissions();
            drop(f);
            if permissions.readonly() {
                return Err("目标文件只读。".into());
            }
            temp.as_file().set_permissions(permissions).map_err(|e| e.to_string())?;
            temp.as_file().sync_all().map_err(|e| e.to_string())?;
            if self.check_copy_target(target)? != Some(expected) {
                return Err("目标文件已修改，请重新另存为。".into());
            }
            temp.persist(target).map_err(|e| e.to_string())?;
        } else {
            temp.as_file().sync_all().map_err(|e| e.to_string())?;
            temp.persist_noclobber(target).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn open(selected: &Path) -> Result<(Self, String, Vec<u8>), String> {
        Self::read(selected, None)
    }

    pub fn read(
        selected: &Path,
        target: Option<PathBuf>,
    ) -> Result<(Self, String, Vec<u8>), String> {
        let path = selected.canonicalize().map_err(|e| e.to_string())?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("文件名无效")?
            .to_owned();
        let extension = ext(&name);
        if target.is_none()
            && !matches!(extension.as_str(), "docx" | "xlsx" | "csv" | "pptx" | "pdf")
        {
            return Err("请选择 Office 文档、CSV 或 PDF".into());
        }
        let mut file = File::open(&path).map_err(|e| e.to_string())?;
        let original = version(&file).map_err(|e| e.to_string())?;
        if !file.metadata().map_err(|e| e.to_string())?.is_file() {
            return Err("请选择普通文件".into());
        }
        if original.len > crate::ui::memory_budget() {
            return Err("文件大小超过本次可用内存".into());
        }
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(usize::try_from(original.len).map_err(|_| "文件过大")?)
            .map_err(|_| "内存不足")?;
        (&mut file)
            .take(original.len.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 != original.len
            || version(&file).map_err(|e| e.to_string())? != original
        {
            return Err("读取期间文件已修改".into());
        }
        let name = if let Some(dest) = &target {
            if !matches!(extension.as_str(), "doc" | "xls" | "ppt" | "xlsb") {
                return Err("不支持的导入类型".into());
            }
            if extension == "xlsb" {
                let zip = zip::ZipArchive::new(Cursor::new(&bytes)).map_err(crate::engine::err)?;
                if zip.index_for_name("xl/workbook.bin").is_none()
                    || zip.len() > 20000
                    || zip
                        .decompressed_size()
                        .is_none_or(|n| n > u128::from(crate::ui::memory_budget()))
                {
                    return Err("二进制工作簿无效或超过可用内存".into());
                }
                if zip.file_names().any(|name| {
                    name.to_ascii_lowercase().split('/').any(|part| {
                        matches!(
                            part,
                            "vbaproject.bin"
                                | "vbadata.xml"
                                | "activex"
                                | "macrosheets"
                                | "intlmacrosheets"
                        )
                    })
                }) {
                    return Err("不支持转换含宏或 ActiveX 控件的工作簿。".into());
                }
            } else if !bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
                return Err("无效的旧版 Office 文档".into());
            }
            dest.file_name()
                .and_then(|s| s.to_str())
                .ok_or("副本文件名无效")?
                .to_owned()
        } else {
            validate_for_open(&bytes, &name)?;
            name
        };
        let readonly = target.is_some()
            || extension == "pdf"
            || original.links > 1
            || file
                .metadata()
                .map_err(|e| e.to_string())?
                .permissions()
                .readonly()
            || File::options().write(true).open(&path).is_err();
        Ok((
            Self {
                selected: selected.to_owned(),
                path,
                original,
                hash: digest(&bytes),
                readonly,
                conversion: target.map(|t| (extension, t)),
                recovery: None,
                restored: false,
            },
            name,
            bytes,
        ))
    }

    pub fn finish_conversion(&mut self, bytes: &[u8]) -> Result<(), String> {
        let (_, path) = self.conversion.as_ref().ok_or("文档已完成转换")?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("副本文件名无效")?;
        validate_for_open(bytes, name)?;
        create_new(path, bytes)?;
        let (saved, _, _) = Self::open(path)?;
        if saved.hash != digest(bytes) {
            return Err("转换副本已被其他程序修改".into());
        }
        *self = saved;
        self.recovery = crate::recovery::Recovery::new(&self.path, bytes).ok();
        Ok(())
    }

    pub fn save(&mut self, bytes: &[u8]) -> Result<(), String> {
        if self.readonly {
            return Err("当前文件只读".into());
        }
        let changed = "原文件已移动、替换或修改，请重新打开";
        let check = || -> Result<File, String> {
            if self.selected.canonicalize().ok().as_ref() != Some(&self.path) {
                return Err(changed.into());
            }
            let file = File::open(&self.path).map_err(|_| changed)?;
            if version(&file).map_err(|_| changed)? != self.original {
                return Err(changed.into());
            }
            Ok(file)
        };
        let mut temp = tempfile::NamedTempFile::new_in(self.path.parent().ok_or(changed)?)
            .map_err(|e| e.to_string())?;
        temp.write_all(bytes).map_err(|e| e.to_string())?;
        fs::set_permissions(
            temp.path(),
            check()?
                .metadata()
                .map_err(|e| e.to_string())?
                .permissions(),
        )
        .map_err(|e| e.to_string())?;
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        std::io::copy(&mut check()?, &mut hasher).map_err(|e| e.to_string())?;
        if hex::encode(hasher.finalize()) != self.hash {
            return Err(changed.into());
        }
        drop(check()?);
        let file = temp.persist(&self.path).map_err(|e| e.to_string())?;
        self.original = version(&file).map_err(|e| e.to_string())?;
        self.hash = digest(bytes);
        Ok(())
    }
}

pub fn create_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use crate::engine::err;
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("目标路径无效")?).map_err(err)?;
    file.write_all(bytes).map_err(err)?;
    file.as_file().sync_all().map_err(err)?;
    file.persist_noclobber(path).map_err(err)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_large_direct_worksheets_can_exceed_the_opening_budget() {
        use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};
        let fixture = |part: &str, active: bool| {
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("[Content_Types].xml", options).unwrap();
            zip.write_all(b"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml").unwrap();
            zip.start_file("xl/workbook.xml", options).unwrap();
            zip.start_file(part, options).unwrap();
            for _ in 0..256 { zip.write_all(&[b' '; 65536]).unwrap(); }
            if active {
                zip.start_file("xl/vbaProject.bin", options).unwrap();
            }
            zip.finish().unwrap().into_inner()
        };
        let sheet = fixture("xl/worksheets/sheet1.xml", false);
        assert!(validate_with_budget(&sheet, "a.xlsx", 1 << 20, true).is_ok());
        assert!(validate_with_budget(&sheet, "a.xlsx", 1 << 20, false).is_err());
        let other = fixture("xl/worksheets/nested/sheet1.xml", false);
        assert!(validate_with_budget(&other, "a.xlsx", 1 << 20, true).is_err());
        let active = fixture("xl/worksheets/sheet1.xml", true);
        assert!(validate_with_budget(&active, "a.xlsx", 1 << 20, true).is_err());
    }

    #[test]
    fn unused_sheetjs_bin_default_only_applies_to_workbooks_without_binary_parts() {
        use zip::{write::SimpleFileOptions, ZipWriter};
        let workbook = |binary: bool, extra: &str| {
            let types = format!(r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
                <Default Extension="bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>
                <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
                {extra}</Types>"#);
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            let options = SimpleFileOptions::default();
            zip.start_file("[Content_Types].xml", options).unwrap();
            zip.write_all(types.as_bytes()).unwrap();
            zip.start_file("xl/workbook.xml", options).unwrap();
            zip.write_all(b"<workbook/>").unwrap();
            if binary { zip.start_file("xl/extra.BIN", options).unwrap(); }
            zip.finish().unwrap().into_inner()
        };
        assert!(validate_for_open(&workbook(false, ""), "report.xlsx").is_ok());
        assert!(validate_for_open(&workbook(true, ""), "report.xlsx").is_err());
        assert!(validate_for_open(&workbook(false, r#"<Override PartName="/xl/book.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>"#), "report.xlsx").is_err());
    }

    #[test]
    fn save_as_writes_a_distinct_file_and_keeps_the_source_binding() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.csv");
        let alias = dir.path().join("alias.csv");
        let dest = dir.path().join("copy.csv");
        fs::write(&source, b"original").unwrap();
        fs::hard_link(&source, &alias).unwrap();
        let (local, _, _) = Local::open(&source).unwrap();
        assert!(local.readonly);
        assert!(local.check_copy_target(&source).is_err());
        assert!(local.check_copy_target(&alias).is_err());
        local.save_copy(&dest, b"first", local.check_copy_target(&dest).unwrap()).unwrap();
        local.save_copy(&dest, b"edited", local.check_copy_target(&dest).unwrap()).unwrap();
        assert_eq!(fs::read(dest).unwrap(), b"edited");
        assert_eq!(fs::read(source).unwrap(), b"original");
    }

    #[test]
    fn save_as_keeps_files_created_or_changed_during_export_validation() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.csv");
        let dest = dir.path().join("report.csv");
        fs::write(&source, "source").unwrap();
        let (local, _, _) = Local::open(&source).unwrap();
        for content in ["new", "other edits"] {
            let target = local.check_copy_target(&dest).unwrap();
            fs::write(&dest, content).unwrap();
            assert!(local.save_copy(&dest, b"stale", target).is_err());
            assert_eq!(fs::read_to_string(&dest).unwrap(), content);
        }
        assert_eq!(fs::read_to_string(&source).unwrap(), "source");
    }

    #[test]
    fn csv_preserves_the_opening_encoding_across_saves() {
        let gbk = CsvEncoding::detect(b"\xd6\xd0,\xce\xc4");
        assert_eq!(gbk.encode(b"ASCII".to_vec()).unwrap(), b"ASCII");
        assert_eq!(
            gbk.encode("中文".as_bytes().to_vec()).unwrap(),
            b"\xd6\xd0\xce\xc4"
        );
        assert!(gbk.encode("🙂".as_bytes().to_vec()).is_err());
        let (four, _, _) = GB18030.encode("🙂");
        assert_eq!(
            CsvEncoding::detect(&four)
                .encode("🙂".as_bytes().to_vec())
                .unwrap(),
            four.as_ref()
        );
        let cp1252 = CsvEncoding::detect(b"prix,\xe9");
        assert_eq!(cp1252.encode("€".as_bytes().to_vec()).unwrap(), b"\x80");
        assert!(cp1252.encode("中文".as_bytes().to_vec()).is_err());
        assert_eq!(CsvEncoding::detect(b"").encode(vec![]).unwrap(), b"");
        assert_eq!(
            CsvEncoding::detect(UTF8_BOM).encode(vec![]).unwrap(),
            UTF8_BOM
        );
        assert!(CsvEncoding::detect(b"\xef\xbb\xbf\xff")
            .encode(vec![])
            .is_err());
    }

    #[test]
    fn writable_csv_saves_to_the_original_and_detects_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("客户.CSV");
        let csv = "\u{feff}名字,备注,数量\r\n李明,\"活动,含\"\"引号\"\"\n和换行\",\r\n";
        for bytes in [csv.as_bytes(), b"\xd6\xd0,\xce\xc4\n", b""] {
            fs::write(&path, bytes).unwrap();
            let (mut local, name, read) = Local::open(&path).unwrap();
            assert_eq!(name, "客户.CSV");
            assert_eq!(read, bytes);
            assert!(!local.readonly);
            local.save(b"changed").unwrap();
            assert_eq!(fs::read(&path).unwrap(), b"changed");
            local.save(b"").unwrap();
            assert_eq!(Local::open(&path).unwrap().2, b"");
            fs::write(&path, b"external").unwrap();
            assert!(local.save(b"overwrite").is_err());
            assert_eq!(fs::read(&path).unwrap(), b"external");
        }
        assert!(validate(b"PK\x03\x04", "fake.csv").is_err());
        for name in ["empty.docx", "empty.xlsx", "empty.pptx"] {
            assert!(validate(b"", name).is_err());
            assert!(validate_for_open(b"", name).is_err());
        }
        assert!(validate(b"", "empty.csv").is_ok());
    }

    #[test]
    fn readonly_csv_refuses_to_replace_original_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("readonly.csv");
        fs::write(&path, b"name,code").unwrap();
        let original = fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&path, readonly).unwrap();
        let (mut local, _, _) = Local::open(&path).unwrap();
        assert!(local.readonly);
        assert!(local.save(b"overwrite").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"name,code");
        fs::set_permissions(path, original).unwrap();
    }
}
