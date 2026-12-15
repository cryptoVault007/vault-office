use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Deserialize)]
struct Entry {
    files: Option<HashMap<String, Entry>>,
    offset: Option<String>,
    size: Option<u64>,
}

pub struct Archive {
    file: Mutex<File>,
    index: HashMap<String, Resource>,
}

struct Resource {
    offset: u64,
    size: u64,
    compressed: bool,
    sha256: String,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Office 资源索引无效")
}

// Reserve once, including the one-byte probe for an oversized stream. The
// converter alone is over 40 MiB and is loaded by both editor and validator.
fn unpack(reader: impl Read, size: u32) -> io::Result<Vec<u8>> {
    if !(1..=64 << 20).contains(&size) {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(size as usize + 1).map_err(|_| io::ErrorKind::OutOfMemory)?;
    reader.take(u64::from(size) + 1).read_to_end(&mut bytes)?;
    if bytes.len() != size as usize {
        return Err(invalid());
    }
    Ok(bytes)
}

pub fn converter(gzip: &[u8]) -> io::Result<Vec<u8>> {
    // The pinned x2t resource is a single gzip member. ISIZE is little-endian.
    let trailer = gzip.last_chunk::<4>().ok_or_else(invalid)?;
    unpack(flate2::read::GzDecoder::new(gzip), u32::from_le_bytes(*trailer))
}

fn read_header(file: &mut impl Read) -> io::Result<(u64, Entry)> {
    let mut prefix = [0; 16];
    file.read_exact(&mut prefix)?;
    let u32at = |i| u32::from_le_bytes(prefix[i..i + 4].try_into().unwrap()) as u64;
    let (header, payload, json) = (u32at(4), u32at(8), u32at(12));
    if u32at(0) != 4 || header != payload + 4 || json + 4 > payload || header > 32 << 20 {
        return Err(invalid());
    }
    // Parsing directly from an unbuffered File issues a system read per JSON byte.
    let mut bytes = vec![0; json as usize];
    file.read_exact(&mut bytes)?;
    Ok((8 + header, serde_json::from_slice(&bytes)?))
}

impl Archive {
    pub fn installed() -> io::Result<Self> {
        let exe = std::env::current_exe()?;
        #[cfg(target_os = "macos")]
        let relative = "../Resources/office.asar";
        #[cfg(not(target_os = "macos"))]
        let relative = "resources/office.asar";
        Self::from_file(crate::integrity::open_locked(
            &exe.parent()
                .unwrap_or(Path::new("."))
                .join(PathBuf::from(relative)),
        )?)
    }

    pub fn from_file(mut file: File) -> io::Result<Self> {
        file.seek(SeekFrom::Start(0))?;
        let (base, root) = read_header(&mut file)?;
        let length = file.metadata()?.len();
        let mut index = HashMap::new();
        fn visit(
            prefix: &str,
            dir: Entry,
            base: u64,
            length: u64,
            index: &mut HashMap<String, Resource>,
        ) -> io::Result<()> {
            for (name, child) in dir.files.ok_or_else(invalid)? {
                if matches!(name.as_str(), "" | "." | "..") || name.contains(['/', '\\', '\0']) {
                    return Err(invalid());
                }
                let key = format!("{prefix}/{name}");
                if child.files.is_some() {
                    visit(&key, child, base, length, index)?;
                } else {
                    let offset = child
                        .offset
                        .and_then(|o| o.parse::<u64>().ok())
                        .and_then(|o| base.checked_add(o))
                        .ok_or_else(invalid)?;
                    let size = child.size.ok_or_else(invalid)?;
                    if offset.checked_add(size).filter(|n| *n <= length).is_none() {
                        return Err(invalid());
                    }
                    let logical = key.strip_suffix(".vault-br");
                    let resource = Resource {
                        offset,
                        size,
                        compressed: logical.is_some(),
                        sha256: String::new(),
                    };
                    if index
                        .insert(logical.unwrap_or(&key).to_owned(), resource)
                        .is_some()
                    {
                        return Err(invalid());
                    }
                }
            }
            Ok(())
        }
        visit("", root, base, length, &mut index)?;
        for resource in index.values_mut() {
            let mut bytes = vec![0; usize::try_from(resource.size).map_err(|_| invalid())?];
            file.seek(SeekFrom::Start(resource.offset))?;
            file.read_exact(&mut bytes)?;
            resource.sha256 = crate::file::digest(&bytes);
        }
        Ok(Self {
            file: Mutex::new(file),
            index,
        })
    }

    pub fn read(&self, key: &str) -> io::Result<Vec<u8>> {
        let resource = self.index.get(key).ok_or(io::ErrorKind::NotFound)?;
        let mut bytes = vec![0; usize::try_from(resource.size).map_err(|_| invalid())?];
        {
            let mut file = self.file.lock().map_err(|_| invalid())?;
            file.seek(SeekFrom::Start(resource.offset))?;
            file.read_exact(&mut bytes)?;
        }
        if crate::file::digest(&bytes) != resource.sha256 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Office 资源摘要不匹配"));
        }
        if !resource.compressed {
            return Ok(bytes);
        }
        let size = u32::from_le_bytes(bytes.get(..4).ok_or_else(invalid)?.try_into().unwrap());
        unpack(brotli_decompressor::Decompressor::new(&bytes[4..], 16 * 1024), size)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converter_does_not_double_capacity_and_rejects_invalid_sizes() {
        use std::io::Write;
        let body = vec![7; 3 * 1024 * 1024 + 1];
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gzip.write_all(&body).unwrap();
        let mut packed = gzip.finish().unwrap();
        let plain = converter(&packed).unwrap();
        assert_eq!(plain, body);
        assert!(plain.capacity() <= body.len() + 4096);
        for n in [0, body.len() as u32 - 1, body.len() as u32 + 1, u32::MAX] {
            packed.last_chunk_mut::<4>().unwrap().copy_from_slice(&n.to_le_bytes());
            assert!(converter(&packed).is_err());
        }
        assert!(converter(b"bad").is_err());
    }

    #[test]
    fn detects_equal_size_resource_change_after_indexing() {
        use std::io::Write;
        let mut file = tempfile::tempfile().unwrap();
        let json = br#"{"files":{"editor.js":{"size":1,"offset":"0"}}}"#;
        let len = json.len() as u32;
        for field in [4, len + 8, len + 4, len] {
            file.write_all(&field.to_le_bytes()).unwrap();
        }
        file.write_all(json).unwrap();
        file.write_all(b"a").unwrap();
        let archive = Archive::from_file(file.try_clone().unwrap()).unwrap();
        assert_eq!(archive.read("/editor.js").unwrap(), b"a");
        file.seek(SeekFrom::End(-1)).unwrap();
        file.write_all(b"b").unwrap();
        assert_eq!(archive.read("/editor.js").unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn reads_archive_header_in_bulk() {
        struct CountReads<'a> {
            data: &'a [u8],
            calls: usize,
        }
        impl Read for CountReads<'_> {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                self.calls += 1;
                self.data.read(out)
            }
        }
        let json = br#"{"files":{"editor.html":{"size":1,"offset":"0"}}}"#;
        let len = json.len() as u32;
        let mut archive: Vec<u8> = [4, len + 8, len + 4, len]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        archive.extend_from_slice(json);
        archive.push(b'x');
        let mut reader = CountReads {
            data: &archive,
            calls: 0,
        };
        let (base, root) = read_header(&mut reader).unwrap();
        assert_eq!(base, 16 + u64::from(len));
        assert_eq!(root.files.unwrap()["editor.html"].size, Some(1));
        assert_eq!(reader.data, b"x");
        assert_eq!(reader.calls, 2);
    }
}
