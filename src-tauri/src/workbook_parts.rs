//! x2t may renumber OOXML parts and relationship IDs. Compare the retained
//! data and connection records instead of ZIP names or serialized XML.
use crate::{
    engine::{err, Result},
    office_zip::{read, replace},
};
use roxmltree::{Document, Node};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{self, Cursor, Read},
};
use zip::ZipArchive;

type Parts = HashMap<(&'static str, Vec<u8>), usize>;

fn parts(bytes: &[u8]) -> Result<Parts> {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(err)?;
    let mut parts = Parts::new();
    let mut add = |kind, key| *parts.entry((kind, key)).or_default() += 1;
    let names: Vec<_> = zip.file_names().map(str::to_owned).collect();
    for name in names {
        let path = name.to_ascii_lowercase();
        if path.starts_with("xl/model/") && path.ends_with(".data") {
            let mut hash = Sha256::new();
            io::copy(&mut zip.by_name(&name).map_err(err)?, &mut hash).map_err(err)?;
            add("Power Pivot 数据模型", hash.finalize().to_vec());
            continue;
        }
        let xml = if path.starts_with("customxml/item") && path.ends_with(".xml") {
            // Excel commonly writes DataMashup as UTF-16, unlike workbook XML.
            let mut data = Vec::new();
            zip.by_name(&name)
                .map_err(err)?
                .read_to_end(&mut data)
                .map_err(err)?;
            let encoding = if data.starts_with(b"<\0") {
                encoding_rs::UTF_16LE
            } else if data.starts_with(b"\0<") {
                encoding_rs::UTF_16BE
            } else {
                encoding_rs::UTF_8
            };
            let (text, _, _) = encoding.decode(&data);
            if !text.contains("DataMashup") {
                continue;
            }
            text.into_owned()
        } else if path == "xl/connections.xml"
            || (path.starts_with("xl/querytables/") && path.ends_with(".xml"))
            || (path.starts_with("xl/externallinks/")
                && (path.ends_with(".xml") || path.ends_with(".rels")))
            || path == "xl/_rels/workbook.xml.rels"
            || (path.starts_with("xl/tables/_rels/") && path.ends_with(".rels"))
        {
            read(&mut zip, &name)?
        } else {
            continue;
        };
        let Ok(doc) = Document::parse(&xml) else {
            continue;
        };
        let root = doc.root_element();
        match root.tag_name().name() {
            "DataMashup" => {
                let payload: String = root.text().unwrap_or_default().split_whitespace().collect();
                add(
                    "Power Query 查询定义",
                    Sha256::digest(payload.as_bytes()).to_vec(),
                );
            }
            "connections" => {
                for connection in root.children().filter(|n| n.has_tag_name("connection")) {
                    add("工作簿连接", vec![]);
                    for node in connection.children().filter(|n| n.is_element()) {
                        match node.tag_name().name() {
                            "dbPr" => {
                                let source = node.attribute("connection").unwrap_or_default();
                                if !source.is_empty() {
                                    add("数据库连接", vec![]);
                                }
                                if source
                                    .to_ascii_lowercase()
                                    .contains("microsoft.mashup.oledb")
                                {
                                    add("Power Query 连接", vec![]);
                                }
                                if node.attribute("command").is_some_and(|s| !s.is_empty()) {
                                    add("连接查询命令", vec![]);
                                }
                            }
                            "webPr" | "textPr" | "olapPr" => add("外部数据源", vec![]),
                            _ => {}
                        }
                    }
                }
            }
            "queryTable" => add("查询表", vec![]),
            "externalLink" => add("工作簿外部链接", vec![]),
            "Relationships" => {
                for rel in root.children().filter(|n| n.has_tag_name("Relationship")) {
                    if rel.attribute("Target").is_none_or(str::is_empty) {
                        continue;
                    }
                    match rel.attribute("Type").unwrap_or_default().rsplit('/').next() {
                        Some("model") => add("数据模型关系", vec![]),
                        Some("connections") => add("数据连接关系", vec![]),
                        Some("queryTable") => add("查询表关系", vec![]),
                        Some("externalLink") => add("外部链接关系", vec![]),
                        Some("externalLinkPath") => add("外部链接路径", vec![]),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    Ok(parts)
}

pub fn check(original: &[u8], exported: &[u8]) -> Result<()> {
    let before = parts(original)?;
    if before.is_empty() {
        return Ok(());
    }
    let after = parts(exported)?;
    for (key, count) in before {
        if after.get(&key).copied().unwrap_or_default() < count {
            return Err(format!(
                "导出后未完整保留{}，已取消保存，原文件未修改。",
                key.0
            ));
        }
    }
    Ok(())
}

const BOOK: &str = "xl/workbook.xml";
const FLAGS: [&str; 3] = [
    "backupFile",
    "saveExternalLinkValues",
    "refreshAllConnections",
];

fn workbook_xml(bytes: &[u8]) -> Result<String> {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(err)?;
    read(&mut zip, BOOK)
}

fn properties<'a, 'b>(root: Node<'a, 'b>) -> Option<Node<'a, 'b>> {
    root.children().find(|n| {
        n.has_tag_name("workbookPr") && n.tag_name().namespace() == root.tag_name().namespace()
    })
}

// x2t drops these three booleans before the SDK sees the workbook. Only fill
// missing attributes, never replace the editor's sheet list, names or settings.
pub fn restore(original: &[u8], exported: Vec<u8>) -> Result<Vec<u8>> {
    check(original, &exported)?;
    let old = workbook_xml(original)?;
    if !FLAGS.iter().any(|key| old.contains(key)) {
        return Ok(exported);
    }
    let source = Document::parse(&old).map_err(err)?;
    let Some(before) = properties(source.root_element()) else {
        return Ok(exported);
    };
    let mut xml = workbook_xml(&exported)?;
    let target = Document::parse(&xml).map_err(err)?;
    let root = target.root_element();
    let after = properties(root);
    let mut attrs = String::new();
    for key in FLAGS {
        if after.is_some_and(|n| n.has_attribute(key)) {
            continue;
        }
        if let Some(value @ ("0" | "1" | "true" | "false")) = before.attribute(key) {
            attrs.push_str(&format!(r#" {key}="{value}""#));
        }
    }
    if attrs.is_empty() {
        return Ok(exported);
    }
    let at = if let Some(node) = after {
        node.range().start
            + xml[node.range()]
                .find([' ', '\t', '\r', '\n', '/', '>'])
                .ok_or("工作簿属性标记无效")?
    } else {
        // workbookPr follows fileVersion and fileSharing, before bookViews,
        // workbookProtection and sheets. Inherit the output's namespace.
        let prefix = root
            .tag_name()
            .namespace()
            .and_then(|ns| root.lookup_prefix(ns))
            .map_or_else(String::new, |p| format!("{p}:"));
        attrs = format!("<{prefix}workbookPr{attrs}/>");
        root.children()
            .find(|n| {
                n.is_element() && !matches!(n.tag_name().name(), "fileVersion" | "fileSharing")
            })
            .ok_or("工作簿缺少工作表信息")?
            .range()
            .start
    };
    xml.insert_str(at, &attrs);
    Document::parse(&xml).map_err(err)?;
    replace(exported, HashMap::from([(BOOK.to_owned(), xml)]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn package(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in files {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn only_restores_missing_booleans_and_keeps_explicit_edits() {
        let source = package(&[(BOOK, br#"<workbook xmlns="urn:sheet"><workbookPr backupFile="1" saveExternalLinkValues="0" refreshAllConnections="false" date1904="1" updateLinks="always"/><sheets/></workbook>"#)]);
        let target = br#"<s:workbook xmlns:s="urn:sheet" xmlns:v="urn:other"><s:workbookPr backupFile="0" updateLinks="never" v:note="keep &amp; edit"/><s:sheets/><s:definedNames><s:definedName name="Revenue">Report!$A$1</s:definedName></s:definedNames></s:workbook>"#;
        let sheet = ("xl/worksheets/sheet1.xml", b"<worksheet/>".as_slice());
        let result = restore(&source, package(&[(BOOK, target), sheet])).unwrap();
        let xml = workbook_xml(&result).unwrap();
        let doc = Document::parse(&xml).unwrap();
        let props = properties(doc.root_element()).unwrap();
        assert_eq!(props.attribute("backupFile"), Some("0"));
        assert_eq!(props.attribute("saveExternalLinkValues"), Some("0"));
        assert_eq!(props.attribute("refreshAllConnections"), Some("false"));
        assert_eq!(props.attribute("date1904"), None);
        assert_eq!(props.attribute("updateLinks"), Some("never"));
        assert_eq!(props.attribute(("urn:other", "note")), Some("keep & edit"));
        assert!(xml.contains("Report!$A$1"));
        let mut zip = ZipArchive::new(Cursor::new(result.as_slice())).unwrap();
        assert_eq!(read(&mut zip, sheet.0).unwrap().as_bytes(), sheet.1);
        assert_eq!(restore(&source, result.clone()).unwrap(), result);
    }

    #[test]
    fn inserts_missing_properties_in_schema_order_with_the_target_namespace() {
        let source = package(&[(BOOK, br#"<a:workbook xmlns:a="urn:strict"><a:workbookPr backupFile="true" saveExternalLinkValues="invalid"/></a:workbook>"#)]);
        let target = package(&[(BOOK, br#"<x:workbook xmlns:x="urn:sheet" xmlns="urn:vendor"><x:fileVersion/><x:fileSharing/><x:bookViews/><x:sheets/></x:workbook>"#)]);
        let xml = workbook_xml(&restore(&source, target).unwrap()).unwrap();
        let doc = Document::parse(&xml).unwrap();
        let props = properties(doc.root_element()).unwrap();
        assert!(props.has_tag_name(("urn:sheet", "workbookPr")));
        assert_eq!(props.attribute("backupFile"), Some("true"));
        assert_eq!(props.attribute("saveExternalLinkValues"), None);
        assert_eq!(
            props.prev_sibling_element().unwrap().tag_name().name(),
            "fileSharing"
        );
        assert_eq!(
            props.next_sibling_element().unwrap().tag_name().name(),
            "bookViews"
        );
    }

    #[test]
    fn checks_model_loss_before_restoring_preferences() {
        let book = (BOOK, b"<workbook><sheets/></workbook>".as_slice());
        let source = package(&[book, ("xl/model/item.data", b"model")]);
        let error = restore(&source, package(&[book])).unwrap_err();
        assert!(error.contains("Power Pivot"));
    }

    #[test]
    fn protects_model_connections_queries_and_external_links() {
        let items: [(&str, &[u8]); 6] = [
            ("xl/model/item.data", b"model data"),
            ("xl/connections.xml", br#"<connections><connection id="1"><dbPr connection="Provider=Microsoft.Mashup.OleDb.1"/></connection></connections>"#),
            ("xl/queryTables/queryTable1.xml", b"<queryTable/>"),
            ("customXml/item1.xml", b"<DataMashup>YWJj</DataMashup>"),
            ("xl/externalLinks/externalLink1.xml", b"<externalLink/>"),
            ("xl/externalLinks/_rels/externalLink1.xml.rels", br#"<Relationships><Relationship Type="r/externalLinkPath" Target="source.xlsx"/></Relationships>"#),
        ];
        let original = package(&items);
        for i in 0..items.len() {
            let mut remaining = items.to_vec();
            remaining.remove(i);
            assert!(
                check(&original, &package(&remaining)).is_err(),
                "{}",
                items[i].0
            );
        }
        let mut stripped = items;
        stripped[1].1 = br#"<connections><connection id="1"/></connections>"#;
        assert!(check(&original, &package(&stripped)).is_err());
    }

    #[test]
    fn allows_renumbering_and_ordinary_pivots() {
        let xml: Vec<_> = "\u{feff}<DataMashup>YWJj</DataMashup>"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let before = package(&[
            ("xl/pivotTables/pivotTable1.xml", b"<pivotTableDefinition/>"),
            ("xl/externalLinks/externalLink1.xml", b"<externalLink/>"),
            ("customXml/item1.xml", &xml),
            (
                "xl/queryTables/queryTable1.xml",
                br#"<queryTable connectionId="5"/>"#,
            ),
        ]);
        let after = package(&[
            ("xl/externalLinks/externalLink2.xml", b"<externalLink/>"),
            ("customXml/item4.xml", b"<DataMashup> YWJj </DataMashup>"),
            (
                "xl/queryTables/queryTable2.xml",
                br#"<queryTable connectionId="7"/>"#,
            ),
        ]);
        assert!(check(&before, &after).is_ok());
        assert!(check(&before, &package(&[])).is_err());
        assert!(check(
            &package(&[("customXml/item1.xml", b"<metadata/>")]),
            &package(&[])
        )
        .is_ok());
    }
}
