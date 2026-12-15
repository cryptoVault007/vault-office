use crate::engine::{err, Result};
use std::{
    collections::HashMap,
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

type Package<'a> = ZipArchive<Cursor<&'a [u8]>>;

pub fn read(zip: &mut Package, name: &str) -> Result<String> {
    let mut text = String::new();
    zip.by_name(name)
        .map_err(err)?
        .read_to_string(&mut text)
        .map_err(err)?;
    Ok(text)
}

pub fn replace(bytes: Vec<u8>, parts: HashMap<String, String>) -> Result<Vec<u8>> {
    if parts.is_empty() {
        return Ok(bytes);
    }
    replace_from(&bytes, parts)
}

// Opening a document already keeps its original package in the document session.
// Read unchanged entries directly from that slice instead of cloning the whole ZIP.
pub fn replace_from(bytes: &[u8], parts: HashMap<String, String>) -> Result<Vec<u8>> {
    if parts.is_empty() {
        return Ok(bytes.to_vec());
    }
    let mut input = ZipArchive::new(Cursor::new(bytes)).map_err(err)?;
    let out = rewrite(&mut input, parts)?;
    Ok(out.finish().map_err(err)?.into_inner())
}

// Keep the writer open until callers have added all related binary parts.
pub fn rewrite(
    input: &mut Package,
    parts: HashMap<String, String>,
) -> Result<ZipWriter<Cursor<Vec<u8>>>> {
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..input.len() {
        let entry = input.by_index(i).map_err(err)?;
        if let Some(xml) = parts.get(entry.name()) {
            out.start_file(entry.name(), SimpleFileOptions::default())
                .map_err(err)?;
            out.write_all(xml.as_bytes()).map_err(err)?;
        } else {
            out.raw_copy_file(entry).map_err(err)?;
        }
    }
    Ok(out)
}
