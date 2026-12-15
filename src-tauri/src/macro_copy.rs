//! Convert a conventional local macro-enabled package before handing it to the SDK.
//! Do not decode VBA, preserve foreign binaries or forward the source archive.
use crate::engine::{err, Result};
use roxmltree::{Document, Node, ParsingOptions};
use std::{
    collections::HashSet,
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const TYPES: &str = "[Content_Types].xml";
const CT: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const REL: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
const VBA: &str = "http://schemas.microsoft.com/office/2006/relationships/vbaProject";
const DATA: &str = "http://schemas.microsoft.com/office/2006/relationships/wordVbaData";
const UNSUPPORTED: &str = "文件包含控件、签名、宏依赖或无法确认的部件，不能安全生成无宏副本。";

fn require(condition: bool) -> Result<()> {
    condition.then_some(()).ok_or_else(|| UNSUPPORTED.into())
}

fn active(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        "vba",
        "macro",
        "activex",
        "signature",
        "oleobject",
        "control",
        "ctrlprop",
        "dialogsheet",
        "customui",
        "attachedtoolbars",
        "webextension",
        "externallink",
        "script",
        "customxml",
        "embedding",
        "querytable",
        "connections",
    ]
    .iter()
    .any(|s| lower.contains(s))
}

fn target_path(from: &str, target: &str) -> Result<String> {
    let mut parts: Vec<_> = from.split('/').collect();
    parts.pop();
    if target.starts_with('/') {
        parts.clear();
    }
    for segment in target.strip_prefix('/').unwrap_or(target).split('/') {
        match segment {
            ".." => require(parts.pop().is_some())?,
            "" | "." => return Err(UNSUPPORTED.into()),
            _ => parts.push(segment),
        }
    }
    Ok(parts.join("/"))
}

// A normal implicit VBA relationship has no explicit r:id consumers.
fn check_content(
    doc: &Document,
    removed_id: Option<&str>,
    workbook: bool,
    has_project: bool,
) -> Result<()> {
    let mut instructions = String::new();
    for node in doc.descendants().filter(Node::is_element) {
        let name = node.tag_name().name();
        require(!matches!(
            name,
            "control"
                | "controls"
                | "oleObj"
                | "oleObject"
                | "object"
                | "signatureLine"
                | "entryMacro"
                | "exitMacro"
                | "FmlaMacro"
                | "customUI"
                | "webExtension"
                | "altChunk"
        ))?;
        for attr in node.attributes() {
            if attr
                .namespace()
                .is_some_and(|ns| ns.ends_with("/relationships"))
            {
                require(Some(attr.value()) != removed_id)?;
            }
            if matches!(
                attr.name(),
                "macro" | "onAction" | "action" | "xlm" | "vbProcedure"
            ) {
                require(attr.name() == "action" && !active(attr.value()))?;
            }
            if attr.name() == "instr" {
                instructions.push_str(attr.value());
            }
        }
        if matches!(name, "instrText" | "delInstrText") {
            instructions.extend(
                node.children()
                    .filter(Node::is_text)
                    .filter_map(|text| text.text()),
            );
        }
        if workbook
            && matches!(
                name,
                "f" | "formula"
                    | "formula1"
                    | "formula2"
                    | "definedName"
                    | "calculatedColumnFormula"
                    | "totalsRowFormula"
            )
        {
            let formula = node
                .children()
                .filter(Node::is_text)
                .filter_map(|text| text.text())
                .collect::<String>()
                .to_ascii_uppercase();
            require(
                !formula.contains('|')
                    && !node
                        .attribute("name")
                        .is_some_and(|v| v.to_ascii_lowercase().contains("auto_")),
            )?;
            // Table1[Amount] is a local structured reference, [1]Sheet!A1 is external.
            for reference in formula.split('[').skip(1) {
                if let Some((book, tail)) = reference.split_once(']') {
                    let sheet = tail
                        .split(['+', '-', '*', '/', '(', ')', ',', ';', '&', '='])
                        .next()
                        .unwrap();
                    require(!book.contains(".XL") && !sheet.contains('!'))?;
                }
            }
            for (before, _) in formula.match_indices('(') {
                let func = formula[..before]
                    .trim_end()
                    .rsplit(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.')))
                    .next()
                    .unwrap();
                const UNSAFE_CALLS: &str =
                    "CALL REGISTER REGISTER.ID UNREGISTER EXEC RUN EVALUATE \
                    EXECUTE.EXCEL4.MACRO GET.CELL GET.WORKBOOK GET.WINDOW GET.DOCUMENT SET.NAME \
                    FORMULA OPEN SAVE.AS FOPEN FREAD FWRITE FCLOSE DDE SQL.REQUEST WEBSERVICE RTD";
                let call = func.strip_prefix("_XLFN.").unwrap_or(func);
                require(!UNSAFE_CALLS.split_ascii_whitespace().any(|f| f == call))?;
                // Only a workbook with an actual VBA project can lose a local VBA UDF.
                const FUNCTIONS: &str = "IF IFERROR AND OR NOT ABS ROUND SUM SUMIF SUMIFS COUNT \
                    COUNTA COUNTIF COUNTIFS AVERAGE MIN MAX VLOOKUP INDEX MATCH DATE TODAY";
                require(
                    !has_project
                        || func.is_empty()
                        || FUNCTIONS.split_ascii_whitespace().any(|f| f == func),
                )?;
            }
        }
    }
    require(!instructions.to_ascii_lowercase().contains("macrobutton"))
}

pub fn convert(input: &[u8], target_ext: &str) -> Result<Vec<u8>> {
    let (main, source, target) = match target_ext {
        "docx" => (
            "word/document.xml",
            "word.document",
            "wordprocessingml.document",
        ),
        "xlsx" => ("xl/workbook.xml", "excel.sheet", "spreadsheetml.sheet"),
        "pptx" => (
            "ppt/presentation.xml",
            "powerpoint.presentation",
            "presentationml.presentation",
        ),
        _ => return Err("仅支持生成 DOCX、XLSX 或 PPTX 副本".into()),
    };
    let (folder, document) = main.split_once('/').unwrap();
    let project = format!("{folder}/vbaProject.bin");
    let main_rels = format!("{folder}/_rels/{document}.rels");
    let budget = crate::ui::memory_budget();
    require(input.len() as u64 <= budget)?;
    let mut zip = ZipArchive::new(Cursor::new(input)).map_err(err)?;
    require(
        zip.len() <= 20_000
            && zip
                .decompressed_size()
                .is_some_and(|s| s <= u128::from(budget)),
    )?;
    // The ZIP reader coalesces identical filenames. Reject ambiguous central directories.
    let end = input
        .len()
        .checked_sub(22 + zip.comment().len())
        .ok_or(UNSUPPORTED)?;
    require(
        &input[end..end + 4] == b"PK\x05\x06"
            && u16::from_le_bytes([input[end + 10], input[end + 11]]) as usize == zip.len(),
    )?;
    let mut names: Vec<_> = zip.file_names().map(str::to_owned).collect();
    let mut seen = HashSet::new();
    for name in &names {
        require(
            !name.contains(['\\', ':', '%', '?', '#'])
                && !name.chars().any(char::is_control)
                && !name
                    .trim_end_matches('/')
                    .split('/')
                    .any(|s| s.is_empty() || s.ends_with(['.', ' ']))
                && seen.insert(name.to_ascii_lowercase()),
        )?;
    }
    let has = |name: &str| zip.index_for_name(name).is_some();
    let has_project = has(&project);
    let data = has("word/vbaData.xml");
    require(
        has(main)
            && has(TYPES)
            && has("_rels/.rels")
            && (!data || (target_ext == "docx" && has_project))
            && data == has("word/_rels/vbaProject.bin.rels"),
    )?;

    let mut output = ZipWriter::new(Cursor::new(Vec::new()));
    let mut removed_id = None;
    names.sort_by_key(|name| !name.ends_with(".rels"));
    for name in names {
        let mut entry = zip.by_name(&name).map_err(err)?;
        require(!entry.encrypted() && !entry.is_symlink())?;
        if entry.is_dir() || name == project || name == "word/vbaData.xml" {
            continue;
        }
        let supplemental = name == "word/_rels/vbaProject.bin.rels";
        require(supplemental || !active(&name))?;
        let size = entry.size();
        if !name.ends_with(".xml") && !name.ends_with(".rels") {
            require(
                (name.starts_with(&format!("{folder}/media/"))
                    || name.starts_with("docProps/thumbnail."))
                    && matches!(
                        crate::file::ext(&name).as_str(),
                        "png" | "jpg" | "jpeg" | "gif" | "bmp" | "tiff" | "tif" | "emf" | "wmf"
                    ),
            )?;
            output
                .start_file(&name, SimpleFileOptions::default())
                .map_err(err)?;
            require(std::io::copy(&mut entry.take(size + 1), &mut output).map_err(err)? == size)?;
            continue;
        }
        require(size <= 32 << 20)?;
        let mut xml = String::new();
        (&mut entry)
            .take(size + 1)
            .read_to_string(&mut xml)
            .map_err(err)?;
        require(xml.len() as u64 == size)?;
        drop(entry);
        let doc = Document::parse_with_options(
            &xml,
            ParsingOptions {
                nodes_limit: 500_000,
                ..Default::default()
            },
        )
        .map_err(err)?;
        let root = doc.root_element();
        let mut edits = Vec::new();
        if name == TYPES {
            require(root.has_tag_name((CT, "Types")))?;
            let mut keys = HashSet::new();
            let (mut primary, mut binary, mut extra) = (false, false, false);
            for node in root.children().filter(Node::is_element) {
                let override_type = node.has_tag_name((CT, "Override"));
                require(override_type || node.has_tag_name((CT, "Default")))?;
                let key = node
                    .attribute(if override_type {
                        "PartName"
                    } else {
                        "Extension"
                    })
                    .ok_or(UNSUPPORTED)?;
                let mime = node.attribute_node("ContentType").ok_or(UNSUPPORTED)?;
                require(
                    keys.insert(key.to_ascii_lowercase())
                        && !node.children().any(|n| n.is_element()),
                )?;
                if override_type {
                    require(key.starts_with('/') && zip.index_for_name(&key[1..]).is_some())?;
                }
                if key.strip_prefix('/') == Some(main) {
                    require(
                        mime.value()
                            == format!("application/vnd.ms-{source}.macroEnabled.main+xml"),
                    )?;
                    primary = true;
                    edits.push((
                        mime.range_value(),
                        format!("application/vnd.openxmlformats-officedocument.{target}.main+xml"),
                    ));
                } else if mime.value() == "application/vnd.ms-office.vbaProject" {
                    require(
                        !binary
                            && (key.strip_prefix('/') == Some(&project)
                                || (!override_type && key == "bin")),
                    )?;
                    binary = true;
                    edits.push((node.range(), String::new()));
                } else if key == "/word/vbaData.xml" {
                    require(mime.value() == "application/vnd.ms-word.vbaData+xml")?;
                    extra = true;
                    edits.push((node.range(), String::new()));
                } else {
                    require(
                        !active(key)
                            && !active(mime.value())
                            && !mime.value().ends_with(".main+xml"),
                    )?;
                }
            }
            require(primary && binary == has_project && extra == data)?;
        } else if name.ends_with(".rels") {
            require(root.has_tag_name((REL, "Relationships")))?;
            let owner = if name == "_rels/.rels" {
                String::new()
            } else {
                let (folder, tail) = name.split_once("/_rels/").ok_or(UNSUPPORTED)?;
                let owner = format!(
                    "{folder}/{}",
                    tail.strip_suffix(".rels").ok_or(UNSUPPORTED)?
                );
                require(zip.index_for_name(&owner).is_some())?;
                owner
            };
            let mut ids = HashSet::new();
            let mut main_count = 0;
            for link in root.children().filter(Node::is_element) {
                let id = link.attribute("Id").ok_or(UNSUPPORTED)?;
                let kind = link.attribute("Type").ok_or(UNSUPPORTED)?;
                let dest = target_path(&owner, link.attribute("Target").ok_or(UNSUPPORTED)?)?;
                require(
                    link.has_tag_name((REL, "Relationship"))
                        && !link.children().any(|n| n.is_element())
                        && ids.insert(id)
                        && !id.is_empty()
                        && link.attribute("TargetMode").is_none_or(|m| m == "Internal")
                        && zip.index_for_name(&dest).is_some(),
                )?;
                if supplemental {
                    require(kind == DATA && dest == "word/vbaData.xml")?;
                } else if kind == VBA {
                    require(name == main_rels && dest == project && removed_id.is_none())?;
                    removed_id = Some(id.to_owned());
                    edits.push((link.range(), String::new()));
                } else if kind == OFFICE {
                    require(owner.is_empty() && dest == main)?;
                    main_count += 1;
                } else {
                    require(
                        !active(kind)
                            && !active(&dest)
                            && (kind.starts_with("http://schemas.openxmlformats.org/")
                                || kind.starts_with("http://schemas.microsoft.com/office/")),
                    )?;
                }
            }
            if supplemental {
                require(ids.len() == 1)?;
                continue;
            }
            require(!owner.is_empty() || main_count == 1)?;
        } else {
            let id = if name == main {
                removed_id.as_deref()
            } else {
                None
            };
            check_content(&doc, id, target_ext == "xlsx", has_project)?;
        }
        for (range, value) in edits.into_iter().rev() {
            xml.replace_range(range, &value);
        }
        output
            .start_file(name, SimpleFileOptions::default())
            .map_err(err)?;
        output.write_all(xml.as_bytes()).map_err(err)?;
    }
    require(has_project == removed_id.is_some())?;
    let bytes = output.finish().map_err(err)?.into_inner();
    crate::file::validate(&bytes, &format!("copy.{target_ext}"))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::office_zip::read;
    use std::collections::BTreeMap;

    fn fixture(ext: &str, mutate: impl FnOnce(&mut BTreeMap<String, String>)) -> Vec<u8> {
        let (folder, main, source, destination) = match ext {
            "docx" => (
                "word",
                "document",
                "word.document",
                "wordprocessingml.document",
            ),
            "xlsx" => ("xl", "workbook", "excel.sheet", "spreadsheetml.sheet"),
            _ => (
                "ppt",
                "presentation",
                "powerpoint.presentation",
                "presentationml.presentation",
            ),
        };
        let bytes = crate::templates::blank(ext, false).unwrap();
        let mut zip = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let mut parts = BTreeMap::new();
        for i in 0..zip.len() {
            let name = zip.by_index(i).unwrap().name().to_owned();
            parts.insert(name.clone(), read(&mut zip, &name).unwrap());
        }
        let mut declarations = format!(
            r#"<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>"#
        );
        if ext == "docx" {
            declarations.push_str(r#"<Override PartName="/word/vbaData.xml" ContentType="application/vnd.ms-word.vbaData+xml"/>"#);
            parts.insert("word/vbaData.xml".into(), "<vbaSuppData/>".into());
            parts.insert("word/_rels/vbaProject.bin.rels".into(), format!(
                r#"<Relationships xmlns="{REL}"><Relationship Id="rId1" Type="{DATA}" Target="vbaData.xml"/></Relationships>"#));
        }
        let types = parts.get_mut(TYPES).unwrap();
        *types = types
            .replace(
                &format!("openxmlformats-officedocument.{destination}.main"),
                &format!("ms-{source}.macroEnabled.main"),
            )
            .replace("</Types>", &(declarations + "</Types>"));
        let rels = parts
            .entry(format!("{folder}/_rels/{main}.xml.rels"))
            .or_insert_with(|| format!(r#"<Relationships xmlns="{REL}"></Relationships>"#));
        *rels = rels.replace("</Relationships>", &format!(
            r#"<Relationship Id="rIdVba" Type="{VBA}" Target="vbaProject.bin"/></Relationships>"#));
        parts.insert(
            format!("{folder}/vbaProject.bin"),
            "discarded opaque bytes".into(),
        );
        mutate(&mut parts);
        let mut out = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in parts {
            out.start_file(name, SimpleFileOptions::default()).unwrap();
            out.write_all(data.as_bytes()).unwrap();
        }
        out.finish().unwrap().into_inner()
    }

    #[test]
    fn converts_only_matching_macro_enabled_packages_and_keeps_content() {
        for (ext, main) in [
            ("docx", "word/document.xml"),
            ("xlsx", "xl/workbook.xml"),
            ("pptx", "ppt/presentation.xml"),
        ] {
            let bytes = fixture(ext, |_| {});
            assert!(crate::file::validate(&bytes, &format!("in.{ext}")).is_err());
            assert!(convert(&bytes, if ext == "xlsx" { "pptx" } else { "xlsx" }).is_err());
            let result = convert(&bytes, ext).unwrap();
            assert!(convert(&result, ext).is_err());
            let mut original = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
            let mut clean = ZipArchive::new(Cursor::new(result.as_slice())).unwrap();
            assert_eq!(
                read(&mut original, main).unwrap(),
                read(&mut clean, main).unwrap()
            );
            for i in 0..clean.len() {
                let name = clean.by_index(i).unwrap().name().to_owned();
                assert!(!active(&name));
                let xml = read(&mut clean, &name).unwrap();
                assert!(!xml.to_ascii_lowercase().contains("vba"));
                Document::parse(&xml).unwrap();
            }
        }
    }

    #[test]
    fn rejects_signatures_controls_ambiguous_packages_and_unsupported_calls() {
        for name in [
            "xl/vbaProjectSignature.bin",
            "_xmlsignatures/sig1.xml",
            "xl/activeX/activeX1.xml",
            "xl/macrosheets/sheet1.xml",
            "xl/intlmacrosheets/sheet1.xml",
            "xl/embeddings/a.bin",
            "xl/../xl/a.xml",
            "xl/vba%50roject.bin",
            "xl/WORKBOOK.xml",
        ] {
            let bytes = fixture("xlsx", |parts| {
                parts.insert(name.into(), "<empty/>".into());
            });
            assert!(convert(&bytes, "xlsx").is_err(), "{name}");
        }
        for formula in ["UserFunction(A1)", "EXEC(A1)", "User<!-- -->Function(A1)"] {
            let bytes = fixture("xlsx", |parts| {
                parts.insert(
                    "xl/worksheets/sheet1.xml".into(),
                    format!("<worksheet><f>{formula}</f></worksheet>"),
                );
            });
            assert!(convert(&bytes, "xlsx").is_err());
        }
    }

    #[test]
    fn no_vba_project_keeps_normal_formulas_but_rejects_active_references() {
        fn sheet(formula: &str) -> Vec<u8> {
            fixture("xlsx", |parts| {
                parts.remove("xl/vbaProject.bin");
                let types = parts.get_mut(TYPES).unwrap();
                *types = types.replace(r#"<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>"#, "");
                let rels = parts.get_mut("xl/_rels/workbook.xml.rels").unwrap();
                *rels = rels.replace(
                    &format!(r#"<Relationship Id="rIdVba" Type="{VBA}" Target="vbaProject.bin"/>"#),
                    "",
                );
                let xml = parts.get_mut("xl/worksheets/sheet1.xml").unwrap();
                *xml = xml.replace(
                    "<sheetData/>",
                    &format!(
                        r#"<sheetData><row r="1"><c r="A1"><f>{formula}</f></c></row></sheetData>"#
                    ),
                );
            })
        }
        let normal =
            "_xlfn.XLOOKUP(A2,Table1[Name],Table1[Amount])+MEDIAN(Table1[[#Data],[Amount]])";
        let bytes = convert(&sheet(normal), "xlsx").unwrap();
        let mut result = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        assert!(read(&mut result, "xl/worksheets/sheet1.xml")
            .unwrap()
            .contains(normal));
        for formula in [
            "[1]Sheet!A1",
            "'[other.xlsx]Data'!B7",
            "REGISTER.ID(A1)",
            "_xlfn.WEBSERVICE(A1)",
            "Get.Workbook(1)",
            "EXEC(A1)",
            "CALL(A1)",
        ] {
            assert!(convert(&sheet(formula), "xlsx").is_err(), "{formula}");
        }
    }

    #[test]
    fn refuses_unaccounted_dependencies_and_supports_override_declarations() {
        for target in ["vbaProject.bin", "absent.xml", "vba%50roject.bin"] {
            let bytes = fixture("docx", |parts| {
                let rels = parts.get_mut("word/_rels/document.xml.rels").unwrap();
                *rels = rels.replace("</Relationships>", &format!(
                    r#"<Relationship Id="extra" Type="{OFFICE}" Target="{target}"/></Relationships>"#));
            });
            assert!(convert(&bytes, "docx").is_err());
        }
        let bytes = fixture("docx", |parts| {
            parts.remove("word/_rels/vbaProject.bin.rels");
        });
        assert!(convert(&bytes, "docx").is_err());
        let bytes = fixture("pptx", |parts| {
            let types = parts.get_mut(TYPES).unwrap();
            *types = types.replace(
                r#"Default Extension="bin""#,
                r#"Override PartName="/ppt/vbaProject.bin""#,
            );
        });
        assert!(convert(&bytes, "pptx").is_ok());
    }
}
