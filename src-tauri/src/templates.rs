//! Create a new document in memory. Only the package's main content type
//! changes when the user chooses a non-macro Office template or slideshow.
use crate::{
    engine::{err, Result},
    office_zip::replace_from,
};
use roxmltree::Document;
use std::{
    collections::HashMap,
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const TYPES: &str = "[Content_Types].xml";
const CT: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const MIME: &str = "application/vnd.openxmlformats-officedocument.";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

fn kind(ext: &str) -> Result<(&'static str, &'static str, &'static str)> {
    match ext {
        "docx" => Ok(("word/document.xml", "wordprocessingml", "document")),
        "xlsx" => Ok(("xl/workbook.xml", "spreadsheetml", "sheet")),
        "pptx" => Ok(("ppt/presentation.xml", "presentationml", "presentation")),
        _ => Err("不支持的文档类型".into()),
    }
}

pub fn instantiate(input: &[u8], ext: &str) -> Result<Vec<u8>> {
    let (main, family, document) = kind(ext)?;
    let budget = crate::ui::memory_budget();
    if input.len() as u64 > budget {
        return Err("模板超过可用内存限制".into());
    }
    let mut zip = ZipArchive::new(Cursor::new(input)).map_err(err)?;
    if zip.len() > 20000
        || zip
            .decompressed_size()
            .is_none_or(|n| n > u128::from(budget))
    {
        return Err("模板过大或项目过多".into());
    }
    let entry = zip.by_name(TYPES).map_err(err)?;
    let size = entry.size();
    if size > 8 << 20 {
        return Err("模板类型声明过大".into());
    }
    let mut xml = String::new();
    entry.take(size + 1).read_to_string(&mut xml).map_err(err)?;
    if xml.len() as u64 != size {
        return Err("模板类型声明大小无效".into());
    }
    let types = Document::parse(&xml).map_err(err)?;
    let path = format!("/{main}");
    let mut names = types.root_element().children().filter(|n| {
        n.has_tag_name((CT, "Override")) && n.attribute("PartName") == Some(path.as_str())
    });
    let attr = names
        .next()
        .and_then(|n| n.attribute_node("ContentType"))
        .filter(|a| {
            names.next().is_none()
                && (a.value() == format!("{MIME}{family}.template.main+xml")
                    || (ext == "pptx"
                        && a.value() == format!("{MIME}presentationml.slideshow.main+xml")))
        })
        .ok_or("模板类型与目标文档不匹配")?;
    xml.replace_range(
        attr.range_value(),
        &format!("{MIME}{family}.{document}.main+xml"),
    );
    let output = replace_from(input, HashMap::from([(TYPES.to_owned(), xml)]))?;
    crate::file::validate_for_open(&output, &format!("new.{ext}"))?;
    Ok(output)
}

fn relationships(links: &[(&str, &str)]) -> String {
    let mut xml = String::from(
        r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    );
    for (index, (kind, target)) in links.iter().enumerate() {
        xml.push_str(&format!(
            r#"<Relationship Id="rId{}" Type="{REL}/{kind}" Target="{target}"/>"#,
            index + 1
        ));
    }
    xml + "</Relationships>"
}

pub fn blank(ext: &str, chinese: bool) -> Result<Vec<u8>> {
    let (main, family, document) = kind(ext)?;
    let mut parts = vec![(
        "_rels/.rels",
        "",
        relationships(&[("officeDocument", main)]),
    )];
    let body = match ext {
        "docx" => {
            // Word stores distances in twentieths of a point.
            let (side, header, footer) = if chinese { (1800, 851, 992) } else { (1440, 720, 720) };
            format!(r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
            <w:pgMar w:top="1440" w:right="{side}" w:bottom="1440" w:left="{side}" w:header="{header}" w:footer="{footer}" w:gutter="0"/>
            </w:sectPr></w:body></w:document>"#)
        }
        "xlsx" => {
            parts.push(("xl/_rels/workbook.xml.rels", "", relationships(&[("worksheet", "worksheets/sheet1.xml")])));
            parts.push(("xl/worksheets/sheet1.xml", "spreadsheetml.worksheet",
                r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>"#.into()));
            format!(r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{REL}">
                <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#)
        }
        "pptx" => {
            // One blank 16:9 slide with a layout, master and theme. The editor
            // uses these links again when inserting a second slide.
            let ns = format!(r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="{REL}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main""#);
            let tree = r#"<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>"#;
            parts.extend([
                ("ppt/_rels/presentation.xml.rels", "", relationships(&[("slideMaster", "slideMasters/slideMaster1.xml"), ("slide", "slides/slide1.xml")])),
                ("ppt/slides/_rels/slide1.xml.rels", "", relationships(&[("slideLayout", "../slideLayouts/slideLayout1.xml")])),
                ("ppt/slideLayouts/_rels/slideLayout1.xml.rels", "", relationships(&[("slideMaster", "../slideMasters/slideMaster1.xml")])),
                ("ppt/slideMasters/_rels/slideMaster1.xml.rels", "", relationships(&[("slideLayout", "../slideLayouts/slideLayout1.xml"), ("theme","../theme/theme1.xml")])),
                ("ppt/slides/slide1.xml", "presentationml.slide", format!("<p:sld {ns}>{tree}</p:sld>")),
                ("ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout", format!(r#"<p:sldLayout {ns} type="blank" preserve="1">{tree}</p:sldLayout>"#)),
                ("ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster", format!(r#"<p:sldMaster {ns}>{tree}
                    <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
                    <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>"#)),
                ("ppt/theme/theme1.xml", "theme", theme()),
            ]);
            format!(r#"<p:presentation {ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
                <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/>
                <p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#)
        }
        _ => unreachable!(),
    };
    let main_type = format!("{family}.{document}.main");
    parts.push((main, &main_type, body));
    let mut types = format!(
        r#"<Types xmlns="{CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>"#
    );
    for (path, kind, _) in &parts {
        if !kind.is_empty() {
            types.push_str(&format!(
                r#"<Override PartName="/{path}" ContentType="{MIME}{kind}+xml"/>"#
            ));
        }
    }
    parts.push((TYPES, "", types + "</Types>"));
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, _, xml) in parts {
        zip.start_file(name, SimpleFileOptions::default())
            .map_err(err)?;
        zip.write_all(xml.as_bytes()).map_err(err)?;
    }
    Ok(zip.finish().map_err(err)?.into_inner())
}

fn theme() -> String {
    let colors = [
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ]
    .into_iter()
    .zip([
        "18181B", "FFFFFF", "273650", "EFF3F8", "3563B2", "D97738", "319D91", "BB8F37", "6A5BB7",
        "A83C65", "195BCB", "823798",
    ])
    .map(|(name, color)| format!(r#"<a:{name}><a:srgbClr val="{color}"/></a:{name}>"#))
    .collect::<String>();
    let fonts = r#"<a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>"#;
    let fill = r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#;
    let lines = format!(r#"<a:ln w="12700">{fill}</a:ln>"#).repeat(3);
    let fills = fill.repeat(3);
    let effects = "<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3);
    format!(
        r#"<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="VaultOffice"><a:themeElements>
        <a:clrScheme name="VaultOffice">{colors}</a:clrScheme>
        <a:fontScheme name="VaultOffice"><a:majorFont>{fonts}</a:majorFont><a:minorFont>{fonts}</a:minorFont></a:fontScheme>
        <a:fmtScheme name="VaultOffice"><a:fillStyleLst>{fills}</a:fillStyleLst><a:lnStyleLst>{lines}</a:lnStyleLst>
        <a:effectStyleLst>{effects}</a:effectStyleLst><a:bgFillStyleLst>{fills}</a:bgFillStyleLst></a:fmtScheme>
        </a:themeElements></a:theme>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::office_zip::{read, replace};

    #[test]
    fn chinese_blank_uses_word_a4_margins_and_header_footer_distances() {
        for chinese in [false, true] {
            let bytes = blank("docx", chinese).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
            let xml = read(&mut zip, "word/document.xml").unwrap();
            assert!(xml.contains(r#"<w:pgSz w:w="11906" w:h="16838"/>"#));
            let sides = if chinese { 1800 } else { 1440 };
            assert!(xml.contains(&format!(r#"w:top="1440" w:right="{sides}" w:bottom="1440" w:left="{sides}""#)));
            assert!(xml.contains(if chinese { r#"w:header="851" w:footer="992""# } else { r#"w:header="720" w:footer="720""# }));
        }
    }

    #[test]
    fn blank_packages_contain_editable_parts() {
        for (ext, part) in [
            ("docx", "word/document.xml"),
            ("xlsx", "xl/worksheets/sheet1.xml"),
            ("pptx", "ppt/slides/slide1.xml"),
        ] {
            let bytes = blank(ext, false).unwrap();
            crate::file::validate_for_open(&bytes, &format!("new.{ext}")).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
            assert!(zip.index_for_name(part).is_some());
            for i in 0..zip.len() {
                let mut xml = String::new();
                zip.by_index(i).unwrap().read_to_string(&mut xml).unwrap();
                Document::parse(&xml).unwrap();
            }
        }
        assert!(blank("docm", false).is_err());
    }

    #[test]
    fn instantiate_changes_only_the_main_type() {
        for (ext, source) in [
            ("docx", "template"),
            ("xlsx", "template"),
            ("pptx", "template"),
            ("pptx", "slideshow"),
        ] {
            let (main, _, document) = kind(ext).unwrap();
            let bytes = blank(ext, false).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
            let original = read(&mut zip, TYPES).unwrap();
            let body = format!("<!--用户模板-->{}", read(&mut zip, main).unwrap());
            let types = original.replace(
                &format!(".{document}.main+xml"),
                &format!(".{source}.main+xml"),
            );
            let input = replace(
                bytes,
                HashMap::from([(main.into(), body.clone()), (TYPES.into(), types)]),
            )
            .unwrap();
            let output = instantiate(&input, ext).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(output.as_slice())).unwrap();
            assert_eq!(read(&mut zip, main).unwrap(), body);
            assert_eq!(read(&mut zip, TYPES).unwrap(), original);
            assert!(instantiate(&output, ext).is_err());
            assert!(instantiate(&input, if ext == "xlsx" { "docx" } else { "xlsx" }).is_err());
        }
    }

    #[test]
    fn reject_active_or_invalid_packages() {
        let bytes = blank("docx", false).unwrap();
        let mut zip = ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let types = read(&mut zip, TYPES).unwrap().replace(".document.main+xml", ".template.main+xml")
            .replace("</Types>", r#"<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>"#);
        let input = replace(bytes, HashMap::from([(TYPES.into(), types)])).unwrap();
        assert!(instantiate(&input, "docx").is_err());
        assert!(instantiate(b"", "docx").is_err());
    }
}
