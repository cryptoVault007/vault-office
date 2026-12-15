//! x2t drops custom shows, embedded fonts and some presentation preferences.
//! Restore them against the exported relationship IDs and live slide order.
use crate::{
    engine::{err, Result},
    office_zip::{read, replace, rewrite},
};
use quick_xml::escape::escape;
use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    io::Cursor,
};
use zip::ZipArchive;

const MAIN: &str = "ppt/presentation.xml";
const PROPS: &str = "ppt/presProps.xml";
const RELS: &str = "ppt/_rels/presentation.xml.rels";
const TYPES: &str = "[Content_Types].xml";
const FONT_REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/font";
const FONT_ERROR: &str = "无法安全保留演示文稿的嵌入字体，已取消保存。";
const AFTER_FONTS: &[&str] = &[
    "custShowLst",
    "photoAlbum",
    "custDataLst",
    "kinsoku",
    "defaultTextStyle",
    "modifyVerifier",
    "extLst",
];
const INVALID: &str = "无法确认自定义放映与幻灯片的对应关系，已取消保存。";

#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Show {
    id: u32,
    name: String,
    slides: Vec<usize>,
}

#[derive(Deserialize)]
struct Snapshot {
    mapping: Vec<Option<usize>>,
    shows: Vec<Show>,
    #[serde(default)]
    edited: bool,
}

// Direct children only. Section extensions also contain a sldIdLst.
fn child<'a, 'b>(node: Node<'a, 'b>, name: &str) -> Option<Node<'a, 'b>> {
    node.children()
        .find(|n| n.has_tag_name(name) && n.tag_name().namespace() == node.tag_name().namespace())
}

fn rid(node: Node) -> Result<String> {
    node.attributes()
        .find(|a| {
            a.name() == "id"
                && a.namespace()
                    .is_some_and(|ns| ns.ends_with("/relationships"))
        })
        .map(|a| a.value().to_owned())
        .ok_or_else(|| INVALID.into())
}

fn slide_ids(root: Node) -> Result<Vec<String>> {
    let Some(list) = child(root, "sldIdLst") else {
        return Ok(vec![]);
    };
    let ids = list
        .children()
        .filter(|n| n.has_tag_name("sldId"))
        .map(rid)
        .collect::<Result<Vec<_>>>()?;
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(INVALID.into());
    }
    Ok(ids)
}

fn definitions(root: Node, ids: &[String]) -> Result<Vec<Show>> {
    let Some(list) = child(root, "custShowLst") else {
        return Ok(vec![]);
    };
    let index: HashMap<_, _> = ids.iter().enumerate().map(|(i, id)| (id, i)).collect();
    let mut result = vec![];
    for show in list.children().filter(Node::is_element) {
        let slides = child(show, "sldLst").ok_or(INVALID)?;
        let mut order = vec![];
        for slide in slides.children().filter(Node::is_element) {
            order.push(*index.get(&rid(slide)?).ok_or(INVALID)?);
        }
        result.push(Show {
            id: show.attribute("id").ok_or(INVALID)?.parse().map_err(err)?,
            name: show.attribute("name").ok_or(INVALID)?.into(),
            slides: order,
        });
    }
    Ok(result)
}

pub fn shows(original: &[u8]) -> Result<Value> {
    let mut zip = ZipArchive::new(Cursor::new(original)).map_err(err)?;
    let xml = read(&mut zip, MAIN)?;
    if !xml.contains("custShowLst") {
        return Ok(Value::Array(vec![]));
    }
    let doc = Document::parse(&xml).map_err(err)?;
    let root = doc.root_element();
    serde_json::to_value(definitions(root, &slide_ids(root)?)?).map_err(err)
}

fn append(root: Node, value: &str) -> Result<String> {
    let mut xml = root.document().input_text().to_owned();
    let end = root.range().end;
    if xml[..end].ends_with("/>") {
        let name = xml[root.range().start + 1..end - 2]
            .split_whitespace()
            .next()
            .ok_or(INVALID)?;
        xml.replace_range(end - 2..end, &format!(">{value}</{name}>"));
    } else {
        let at = xml[..end].rfind("</").ok_or(INVALID)?;
        xml.insert_str(at, value);
    }
    Document::parse(&xml).map_err(err)?;
    Ok(xml)
}

fn set_child(root: Node, name: &str, before: &[&str], value: &str) -> Result<String> {
    let mut xml = root.document().input_text().to_owned();
    let range = if let Some(node) = child(root, name) {
        node.range()
    } else if let Some(node) = root
        .children()
        .find(|n| before.contains(&n.tag_name().name()))
    {
        node.range().start..node.range().start
    } else {
        return append(root, value);
    };
    xml.replace_range(range, value);
    Document::parse(&xml).map_err(err)?;
    Ok(xml)
}

// Preserve namespace bindings inherited by extension data from the source root.
fn namespaces(node: Node, target: Node) -> String {
    let mut text = String::new();
    for ns in node.namespaces() {
        if target.lookup_namespace_uri(ns.name()) == Some(ns.uri()) {
            continue;
        }
        let prefix = ns.name().map(|p| format!(":{p}")).unwrap_or_default();
        text.push_str(&format!(r#" xmlns{prefix}="{}""#, escape(ns.uri())));
    }
    text
}

fn apply_shows(source: Node, target: Node, ids: &[String], shows: &[Show]) -> Result<String> {
    let mut seen = HashSet::new();
    let mut list = String::new();
    let mut extensions = HashMap::new();
    if let Some(old) = child(source, "custShowLst") {
        for n in old.children().filter(Node::is_element) {
            if let Some(ext) = child(n, "extLst") {
                let id: u32 = n.attribute("id").ok_or(INVALID)?.parse().map_err(err)?;
                extensions.insert(
                    id,
                    (
                        namespaces(n, target),
                        &source.document().input_text()[ext.range()],
                    ),
                );
            }
        }
    }
    for show in shows {
        if !seen.insert(show.id) || show.slides.is_empty() || show.name.chars().any(|c| c < ' ') {
            return Err(INVALID.into());
        }
        let (ns, ext) = extensions.remove(&show.id).unwrap_or_default();
        list.push_str(&format!(
            r#"<p:custShow name="{}" id="{}"{ns}><p:sldLst>"#,
            escape(&show.name),
            show.id
        ));
        for &index in &show.slides {
            let id = ids.get(index).ok_or(INVALID)?;
            list.push_str(&format!(r#"<p:sld r:id="{}"/>"#, escape(id)));
        }
        list.push_str(&format!("</p:sldLst>{ext}</p:custShow>"));
    }
    if !list.is_empty() {
        list = format!("<p:custShowLst>{list}</p:custShowLst>");
    }
    set_child(target, "custShowLst", &AFTER_FONTS[1..], &list)
}

fn apply_settings(source: Node, target: Node, shows: &[Show]) -> Result<String> {
    // Loop is editable in the SDK. Keep its explicit value, even when unchecked.
    let loop_value = child(target, "showPr").and_then(|s| s.attribute("loop"));
    let xml = source.document().input_text();
    let mut value = format!("<p:showPr{}", namespaces(source, target));
    for attr in source.attributes() {
        if attr.name() == "loop" && loop_value.is_some() {
            continue;
        }
        value.push(' ');
        value.push_str(&xml[attr.range()]);
    }
    if let Some(v) = loop_value {
        value.push_str(&format!(r#" loop="{}""#, escape(v)));
    }
    value.push('>');
    for item in source.children().filter(Node::is_element) {
        if item.has_tag_name("custShow") {
            let id: u32 = item.attribute("id").ok_or(INVALID)?.parse().map_err(err)?;
            if !shows.iter().any(|s| s.id == id) {
                value.push_str("<p:sldAll/>");
                continue;
            }
        }
        value.push_str(&xml[item.range()]);
    }
    value.push_str("</p:showPr>");
    set_child(target, "showPr", &["clrMru", "extLst"], &value)
}

// x2t drops these PowerPoint preferences, even after a plain text edit.
// Preserve only known scalar extensions. Other extensions may reference
// parts or relationship IDs which no longer exist in the exported package.
fn restore_preferences(old: Node, output: String) -> Result<String> {
    let Some(source) = child(old, "extLst") else {
        return Ok(output);
    };
    let doc = Document::parse(&output).map_err(err)?;
    let root = doc.root_element();
    let list = child(root, "extLst");
    let mut retained: HashSet<_> = list
        .into_iter()
        .flat_map(|l| l.children())
        .filter_map(|n| n.attribute("uri").map(str::to_ascii_uppercase))
        .collect();
    let mut missing = String::new();
    for ext in source.children().filter(Node::is_element) {
        let Some(uri) = ext.attribute("uri") else {
            continue;
        };
        let uri = uri.to_ascii_uppercase();
        if !retained.insert(uri.clone()) {
            continue;
        }
        let (name, year) = match uri.as_str() {
            "{E76CE94A-603C-4142-B9EB-6D1370010A27}" => ("discardImageEditData", 2010),
            "{D31A062A-798A-4329-ABDD-BBA856620510}" => ("defaultImageDpi", 2010),
            "{FD5EFAAD-0ECE-453E-9831-46B23BE46B34}" => ("chartTrackingRefBased", 2012),
            _ => continue,
        };
        let ns = format!("http://schemas.microsoft.com/office/powerpoint/{year}/main");
        let Some(item) = ext.children().find(|n| n.has_tag_name((ns.as_str(), name))) else {
            continue;
        };
        let Some(value) = item.attribute("val") else {
            continue;
        };
        missing.push_str(&format!(
            r#"<p:ext uri="{uri}"><pref:{name} xmlns:pref="{ns}" val="{}"/></p:ext>"#,
            escape(value)
        ));
    }
    if missing.is_empty() {
        return Ok(output);
    }
    match list {
        Some(list) => append(list, &missing),
        None => append(root, &format!("<p:extLst>{missing}</p:extLst>")),
    }
}

type Package<'a> = ZipArchive<Cursor<&'a [u8]>>;

// Fonts are package resources, independent of slide order or edited text.
// Do not restore an entire old relationships file over the editor's new one.
fn restore_fonts(
    source: &mut Package,
    target: &mut Package,
    list: Node,
    parts: &mut HashMap<String, String>,
) -> Result<Vec<(String, String)>> {
    let main = match parts.remove(MAIN) {
        Some(xml) => xml,
        None => read(target, MAIN)?,
    };
    let doc = Document::parse(&main).map_err(err)?;
    let root = doc.root_element();
    if child(root, "embeddedFontLst").is_some_and(|l| child(l, "embeddedFont").is_some()) {
        parts.insert(MAIN.into(), main);
        return Ok(vec![]);
    }
    let source_rels = read(source, RELS)?;
    let rels = Document::parse(&source_rels).map_err(err)?;
    let mut paths = HashMap::new();
    for rel in rels.root_element().children().filter(Node::is_element) {
        if matches!(
            rel.attribute("Type"),
            Some(FONT_REL | "http://purl.oclc.org/ooxml/officeDocument/relationships/font")
        ) && matches!(rel.attribute("TargetMode"), None | Some("Internal"))
        {
            let id = rel.attribute("Id").ok_or(FONT_ERROR)?;
            let path = rel.attribute("Target").ok_or(FONT_ERROR)?;
            if paths.insert(id, path).is_some() {
                return Err(FONT_ERROR.into());
            }
        }
    }
    let output_rels = read(target, RELS)?;
    let relationships = Document::parse(&output_rels).map_err(err)?;
    let used: HashSet<_> = relationships
        .root_element()
        .children()
        .filter_map(|n| n.attribute("Id"))
        .collect();
    let mut files = vec![];
    let mut mapped = HashMap::new();
    let (mut links, mut overrides, mut fonts) = (String::new(), String::new(), String::new());
    let mut counter = 0;
    for font in list.children().filter(|n| n.has_tag_name("embeddedFont")) {
        let face = child(font, "font").ok_or(FONT_ERROR)?;
        fonts.push_str("<p:embeddedFont><p:font");
        for name in ["typeface", "panose", "pitchFamily", "charset"] {
            if let Some(value) = face.attribute(name) {
                fonts.push_str(&format!(r#" {name}="{}""#, escape(value)))
            }
        }
        fonts.push_str("/>");
        for style in ["regular", "bold", "italic", "boldItalic"] {
            let Some(n) = child(font, style) else {
                continue;
            };
            let source_id = rid(n).map_err(|_| FONT_ERROR)?;
            let path = *paths.get(source_id.as_str()).ok_or(FONT_ERROR)?;
            let name = path
                .strip_prefix("/ppt/")
                .unwrap_or(path)
                .strip_prefix("fonts/")
                .ok_or(FONT_ERROR)?;
            if !name.to_ascii_lowercase().ends_with(".fntdata") || name.contains(['/', '\\']) {
                return Err(FONT_ERROR.into());
            }
            let id = mapped.entry(name).or_insert_with(|| loop {
                counter += 1;
                let id = format!("rId{counter}");
                let path = format!("fonts/font{counter}.fntdata");
                let dest = format!("ppt/{path}");
                if used.contains(id.as_str()) || target.index_for_name(&dest).is_some() {
                    continue;
                }
                links.push_str(&format!(
                    r#"<Relationship Id="{id}" Type="{FONT_REL}" Target="{path}"/>"#
                ));
                overrides.push_str(&format!(
                    r#"<Override PartName="/{dest}" ContentType="application/x-fontdata"/>"#
                ));
                files.push((format!("ppt/fonts/{name}"), dest));
                break id;
            });
            fonts.push_str(&format!(r#"<p:{style} r:id="{id}"/>"#));
        }
        fonts.push_str("</p:embeddedFont>");
    }
    let types = read(target, TYPES)?;
    let types = Document::parse(&types).map_err(err)?;
    parts.insert(TYPES.into(), append(types.root_element(), &overrides)?);
    parts.insert(RELS.into(), append(relationships.root_element(), &links)?);
    let value = format!("<p:embeddedFontLst>{fonts}</p:embeddedFontLst>");
    parts.insert(
        MAIN.into(),
        set_child(root, "embeddedFontLst", AFTER_FONTS, &value)?,
    );
    Ok(files)
}

pub fn restore(original: &[u8], exported: Vec<u8>, snapshot: &Value) -> Result<Vec<u8>> {
    let mut source = ZipArchive::new(Cursor::new(original)).map_err(err)?;
    let main = read(&mut source, MAIN)?;
    let props = if source.index_for_name(PROPS).is_some() {
        read(&mut source, PROPS)?
    } else {
        String::new()
    };
    let custom = main.contains("custShowLst") || snapshot["edited"] == true;
    let fonts = main.contains("embeddedFontLst");
    let preferences = props.contains("showPr") || props.contains("extLst");
    if !custom && !preferences && !fonts {
        return Ok(exported);
    }

    let mut zip = ZipArchive::new(Cursor::new(exported.as_slice())).map_err(err)?;
    let mut parts = HashMap::new();
    let mut shows = vec![];
    if custom {
        let state: Snapshot = serde_json::from_value(snapshot.clone()).map_err(|_| INVALID)?;
        let output = read(&mut zip, MAIN)?;
        let old = Document::parse(&main).map_err(err)?;
        let new = Document::parse(&output).map_err(err)?;
        let (old, new) = (old.root_element(), new.root_element());
        let (previous, current) = (slide_ids(old)?, slide_ids(new)?);
        let mut positions = vec![None; previous.len()];
        if state.mapping.len() != current.len() {
            return Err(INVALID.into());
        }
        for (i, index) in state.mapping.iter().enumerate() {
            if let Some(index) = index {
                if positions
                    .get_mut(*index)
                    .ok_or(INVALID)?
                    .replace(i)
                    .is_some()
                {
                    return Err(INVALID.into());
                }
            }
        }
        shows = state.shows;
        if !state.edited {
            let mut expected = definitions(old, &previous)?;
            for s in &mut expected {
                s.slides = s.slides.iter().filter_map(|&i| positions[i]).collect();
            }
            expected.retain(|s| !s.slides.is_empty());
            if expected != shows {
                return Err(INVALID.into());
            }
        }
        parts.insert(MAIN.into(), apply_shows(old, new, &current, &shows)?);
    }
    if preferences && (props.contains("showPr") || zip.index_for_name(PROPS).is_some()) {
        let old = Document::parse(&props).map_err(err)?;
        let initial = read(&mut zip, PROPS)?;
        let mut out = initial.clone();
        if let Some(settings) = child(old.root_element(), "showPr") {
            let new = Document::parse(&out).map_err(err)?;
            out = apply_settings(settings, new.root_element(), &shows)?;
        }
        out = restore_preferences(old.root_element(), out)?;
        if out != initial {
            parts.insert(PROPS.into(), out);
        }
    }
    if fonts {
        let doc = Document::parse(&main).map_err(err)?;
        if let Some(list) = child(doc.root_element(), "embeddedFontLst") {
            let copies = restore_fonts(&mut source, &mut zip, list, &mut parts)?;
            if !copies.is_empty() {
                let mut writer = rewrite(&mut zip, parts)?;
                for (name, dest) in copies {
                    let file = source.by_name(&name).map_err(|_| FONT_ERROR)?;
                    writer.raw_copy_file_rename(file, dest).map_err(err)?;
                }
                return Ok(writer.finish().map_err(err)?.into_inner());
            }
        }
    }
    replace(exported, parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    fn deck(ids: &[&str], custom: &str, props: &str) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let ns = r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships""#;
        let slides: String = ids
            .iter()
            .enumerate()
            .map(|(i, r)| format!(r#"<p:sldId id="{}" r:id="{r}"/>"#, 256 + i))
            .collect();
        zip.start_file(MAIN, SimpleFileOptions::default()).unwrap();
        write!(zip, r#"<p:presentation {ns}><p:sldIdLst>{slides}</p:sldIdLst><p:notesSz/>{custom}<p:defaultTextStyle/><p:extLst/></p:presentation>"#).unwrap();
        zip.start_file(PROPS, SimpleFileOptions::default()).unwrap();
        write!(
            zip,
            r#"<p:presentationPr {ns}>{props}<p:extLst/></p:presentationPr>"#
        )
        .unwrap();
        zip.finish().unwrap().into_inner()
    }

    const CUSTOM: &str = r#"<p:custShowLst><p:custShow name="倒序&amp;重复" id="0"><p:sldLst><p:sld r:id="rId3"/><p:sld r:id="rId2"/><p:sld r:id="rId3"/></p:sldLst></p:custShow></p:custShowLst>"#;
    const SETTINGS: &str = r#"<p:showPr loop="1" useTimings="0"><p:kiosk restart="5000"/><p:custShow id="0"/></p:showPr>"#;

    #[test]
    fn retains_missing_image_and_chart_preferences_but_keeps_new_values() {
        let dpi = r#"<p:ext uri="{D31A062A-798A-4329-ABDD-BBA856620510}"><p14:defaultImageDpi xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" val="220"/></p:ext>"#;
        let chart = r#"<p:ext uri="{FD5EFAAD-0ECE-453E-9831-46B23BE46B34}"><p15:chartTrackingRefBased xmlns:p15="http://schemas.microsoft.com/office/powerpoint/2012/main" val="1"/></p:ext>"#;
        let make = |extensions: &str| {
            let bytes = deck(&["rId2"], "", "");
            let xml = read(
                &mut ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap(),
                PROPS,
            )
            .unwrap();
            replace(
                bytes,
                HashMap::from([(
                    PROPS.into(),
                    xml.replace("<p:extLst/>", &format!("<p:extLst>{extensions}</p:extLst>")),
                )]),
            )
            .unwrap()
        };
        let original = make(&format!("{dpi}{chart}"));
        let output = make(&dpi.replace("220", "150"));
        let saved = restore(&original, output, &Value::Null).unwrap();
        let xml = read(
            &mut ZipArchive::new(Cursor::new(saved.as_slice())).unwrap(),
            PROPS,
        )
        .unwrap();
        assert!(xml.contains("chartTrackingRefBased"));
        assert!(xml.contains("150") && !xml.contains("220"));
        assert_eq!(xml.matches("defaultImageDpi").count(), 1);
    }

    #[test]
    fn preserves_only_referenced_internal_fonts_and_remaps_colliding_ids() {
        let list = r#"<p:embeddedFontLst><p:embeddedFont><p:font typeface="Example &amp; Co"/><p:regular r:id="rId1"/><p:bold r:id="rId1"/></p:embeddedFont></p:embeddedFontLst>"#;
        let package = |input: bool, name: &str| {
            let data = if input {
                deck(&["rId2"], list, "")
            } else {
                deck(&["rId1"], "", "")
            };
            let mut z = ZipWriter::new_append(Cursor::new(data)).unwrap();
            let rel = if input {
                format!(r#"<Relationship Id="rId1" Type="{FONT_REL}" Target="{name}"/>"#)
            } else {
                r#"<Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/>"#.into()
            };
            let mut add = |path: &str, bytes: &[u8]| {
                z.start_file(path, SimpleFileOptions::default()).unwrap();
                z.write_all(bytes).unwrap()
            };
            add(
                RELS,
                format!("<Relationships>{rel}</Relationships>").as_bytes(),
            );
            add(TYPES, b"<Types/>");
            if input {
                add("ppt/fonts/font1.fntdata", b"\x00\xfffont");
                add("ppt/fonts/unused.fntdata", b"unused");
            }
            z.finish().unwrap().into_inner()
        };
        let original = package(true, "fonts/font1.fntdata");
        let export = package(false, "");
        let first = restore(&original, export.clone(), &Value::Null).unwrap();
        let saved = restore(&first, export.clone(), &Value::Null).unwrap();
        let mut z = ZipArchive::new(Cursor::new(saved.as_slice())).unwrap();
        let text = read(&mut z, MAIN).unwrap();
        let doc = Document::parse(&text).unwrap();
        let font = doc
            .descendants()
            .find(|n| n.has_tag_name("embeddedFont"))
            .unwrap();
        let id = rid(child(font, "regular").unwrap()).unwrap();
        assert_eq!(id, "rId2");
        assert_eq!(
            child(font, "font").unwrap().attribute("typeface"),
            Some("Example & Co")
        );
        assert_eq!(id, rid(child(font, "bold").unwrap()).unwrap());
        let xml = read(&mut z, RELS).unwrap();
        let rels = Document::parse(&xml).unwrap();
        let target = rels
            .descendants()
            .find(|n| n.attribute("Id") == Some(&id))
            .unwrap()
            .attribute("Target")
            .unwrap();
        assert_eq!(
            z.file_names()
                .filter(|name| name.ends_with(".fntdata"))
                .count(),
            1
        );
        let path = format!("ppt/{target}");
        // PowerPoint rejects a stale ZIP central directory before the font parts.
        let index = z.index_for_name(&path).unwrap();
        let previous = z.by_index(index - 1).unwrap();
        let end = previous.data_start() + previous.compressed_size();
        drop(previous);
        assert_eq!(z.by_index(index).unwrap().header_start(), end);
        let mut data = vec![];
        std::io::Read::read_to_end(&mut z.by_name(&path).unwrap(), &mut data).unwrap();
        assert_eq!(data, b"\x00\xfffont");
        assert!(read(&mut z, TYPES)
            .unwrap()
            .contains("application/x-fontdata"));
        assert!(restore(
            &package(true, "../fonts/font1.fntdata"),
            export,
            &Value::Null
        )
        .is_err());
    }

    #[test]
    fn reorders_slides_and_preserves_repeats_settings_and_edited_loop() {
        let original = deck(&["rId2", "rId3"], CUSTOM, SETTINGS);
        assert_eq!(shows(&original).unwrap()[0]["slides"], json!([1, 0, 1]));
        let output = deck(&["rId4", "rId5", "rId6"], "", r#"<p:showPr loop="0"/>"#);
        let state =
            json!({"mapping":[1,null,0],"shows":[{"id":0,"name":"倒序&重复","slides":[0,2,0]}]});
        let saved = restore(&original, output, &state).unwrap();
        assert_eq!(shows(&saved).unwrap(), state["shows"]);
        let mut zip = ZipArchive::new(Cursor::new(saved.as_slice())).unwrap();
        let xml = read(&mut zip, MAIN).unwrap();
        assert!(xml.find("<p:custShowLst>").unwrap() < xml.find("<p:defaultTextStyle").unwrap());
        let props = read(&mut zip, PROPS).unwrap();
        let doc = Document::parse(&props).unwrap();
        let group = child(doc.root_element(), "showPr").unwrap();
        assert_eq!(group.attribute("loop"), Some("0"));
        assert_eq!(group.attribute("useTimings"), Some("0"));
        assert_eq!(
            child(group, "kiosk").unwrap().attribute("restart"),
            Some("5000")
        );
        assert_eq!(child(group, "custShow").unwrap().attribute("id"), Some("0"));
    }

    #[test]
    fn removing_slides_prunes_deleted_entries_and_dangling_references() {
        let original = deck(&["rId2", "rId3"], CUSTOM, SETTINGS);
        let export = deck(&["rId7"], "", "");
        let first = json!({"mapping":[0],"shows":[{"id":0,"name":"倒序&重复","slides":[0]}]});
        let saved = restore(&original, export.clone(), &first).unwrap();
        assert_eq!(shows(&saved).unwrap(), first["shows"]);
        let last = restore(&saved, export, &json!({"mapping":[null],"shows":[]})).unwrap();
        assert_eq!(shows(&last).unwrap(), json!([]));
        let props = read(
            &mut ZipArchive::new(Cursor::new(last.as_slice())).unwrap(),
            PROPS,
        )
        .unwrap();
        assert!(props.contains("<p:sldAll/>") && !props.contains("custShow"));
    }

    #[test]
    fn creates_a_show_and_rejects_unverifiable_mappings() {
        let original = deck(&["rId2", "rId3"], "", "");
        assert_eq!(
            restore(&original, original.clone(), &Value::Null).unwrap(),
            original
        );
        let mut state = json!({"mapping":[0,1],"edited":true,"shows":[{"id":0,"name":"A \"B\" <C>","slides":[1]}]});
        let saved = restore(&original, original.clone(), &state).unwrap();
        assert_eq!(shows(&saved).unwrap(), state["shows"]);
        assert!(restore(&saved, original.clone(), &Value::Null).is_err());
        for mapping in [json!([0, 0]), json!([0, 2]), json!([0])] {
            state["mapping"] = mapping;
            assert!(restore(&saved, original.clone(), &state).is_err());
        }
        state["mapping"] = json!([0, 1]);
        state["shows"][0]["slides"] = json!([2]);
        assert!(restore(&saved, original, &state).is_err());
    }
}
