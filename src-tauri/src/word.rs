//! Preserve East Asian paragraph units and field metadata across the x2t model.
//! Paragraph identity survives moves; ordinal position and text alone do not.
use crate::engine::{err, Result};
use crate::office_zip::{read, replace};
use quick_xml::escape::escape;
use roxmltree::{Document, Node};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::Cursor,
    ops::Range,
};
use zip::ZipArchive;

const W: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const W14: &str = "http://schemas.microsoft.com/office/word/2010/wordml";
const UNITS: [&str; 4] = ["firstLineChars", "hangingChars", "leftChars", "rightChars"];
const DOC: &str = "word/document.xml";
const STYLES: &str = "word/styles.xml";
type Edits = Vec<(Range<usize>, String)>;

fn apply(xml: &str, mut edits: Edits) -> Result<Option<String>> {
    if edits.is_empty() {
        return Ok(None);
    }
    edits.sort_by_key(|(r, _)| (r.start, r.end));
    let mut out = String::with_capacity(xml.len());
    let mut offset = 0;
    for (range, value) in edits {
        if range.start < offset {
            return Err("文档排版属性冲突，已取消保存".into());
        }
        out.push_str(&xml[offset..range.start]);
        out.push_str(&value);
        offset = range.end;
    }
    out.push_str(&xml[offset..]);
    Ok(Some(out))
}
fn child<'a, 'b>(node: Node<'a, 'b>, name: &str) -> Option<Node<'a, 'b>> {
    node.children().find(|n| n.has_tag_name((W, name)))
}
fn raw<'a>(n: Node<'_, 'a>) -> &'a str {
    &n.document().input_text()[n.range()]
}
fn insert(edits: &mut Edits, at: usize, value: String) {
    edits.push((at..at, value));
}
fn after_name(node: Node) -> usize {
    node.range().start + raw(node).find([' ', '\t', '\r', '\n', '/', '>']).unwrap()
}
fn attr(edits: &mut Edits, node: Node, name: &str, value: &str) {
    if let Some(a) = node.attribute_node((W, name)) {
        edits.push((a.range_value(), escape(value).into_owned()));
    } else {
        insert(
            edits,
            after_name(node),
            format!(" w:{name}=\"{}\"", escape(value)),
        );
    }
}
fn toc(n: Node) -> bool {
    n.has_tag_name((W, "fldSimple"))
        && n.attribute((W, "instr"))
            .and_then(|s| s.split_whitespace().next())
            .is_some_and(|kind| kind.eq_ignore_ascii_case("TOC"))
}

fn fields<'a, 'b>(p: Node<'a, 'b>) -> impl Iterator<Item = Node<'a, 'b>> {
    p.descendants().filter(move |n| {
        (toc(*n)
            || (n.has_tag_name((W, "fldChar")) && n.attribute((W, "fldCharType")) == Some("begin")))
            && n.ancestors().find(|a| a.has_tag_name((W, "p"))) == Some(p)
    })
}

// Inserting a field before an existing one must not move its lock to the new
// field. Collect the instruction of each field separately, even inside IF.
fn by_instruction<'a, 'b>(p: Node<'a, 'b>) -> HashMap<String, Vec<Node<'a, 'b>>> {
    let mut stack = Vec::new();
    let mut codes: Vec<(Node, String)> = Vec::new();
    for n in p
        .descendants()
        .filter(|n| n.is_element() && n.ancestors().find(|a| a.has_tag_name((W, "p"))) == Some(p))
    {
        if toc(n) {
            codes.push((n, n.attribute((W, "instr")).unwrap().to_owned()));
        } else if n.has_tag_name((W, "fldChar")) {
            match n.attribute((W, "fldCharType")) {
                Some("begin") => {
                    stack.push(Some(codes.len()));
                    codes.push((n, String::new()));
                }
                Some("separate") => {
                    if let Some(top) = stack.last_mut() {
                        *top = None;
                    }
                }
                Some("end") => {
                    stack.pop();
                }
                _ => {}
            }
        } else if n.has_tag_name((W, "instrText")) {
            if let Some(Some(index)) = stack.last() {
                codes[*index].1.push_str(n.text().unwrap_or_default());
            }
        }
    }
    let mut groups: HashMap<_, Vec<_>> = HashMap::new();
    for (field, code) in codes {
        if !code.trim().is_empty() {
            groups
                .entry(code.trim().to_owned())
                .or_default()
                .push(field);
        }
    }
    groups
}
fn para_id(n: Node) -> Option<String> {
    n.attribute((W14, "paraId"))
        .and_then(|s| u32::from_str_radix(s, 16).ok())
        .filter(|&id| id != 0)
        .map(|id| format!("{id:08X}"))
}

// Derive the same missing IDs when reading the untouched original during Save.
fn indexed<'a, 'b>(
    doc: &'a Document<'b>,
    seen: &mut HashSet<String>,
) -> Vec<(String, Node<'a, 'b>)> {
    let used: HashSet<_> = doc.descendants().filter_map(para_id).collect();
    let mut next = 0x60000000u32 + seen.len() as u32;
    doc.descendants()
        .filter(|n| n.has_tag_name((W, "p")))
        .map(|p| {
            let id = para_id(p)
                .filter(|id| seen.insert(id.clone()))
                .unwrap_or_else(|| loop {
                    next += 1;
                    let id = format!("{next:08X}");
                    if !used.contains(&id) && seen.insert(id.clone()) {
                        break id;
                    }
                });
            (id, p)
        })
        .collect()
}
fn formatting(p: Node) -> Value {
    let mut info = json!({});
    if let Some(pr) = child(p, "pPr") {
        if let Some(ind) = child(pr, "ind") {
            for name in UNITS {
                if let Some(v) = ind.attribute((W, name)).and_then(|s| s.parse::<i32>().ok()) {
                    info[name] = json!(v);
                }
            }
        }
        if child(pr, "jc").and_then(|e| e.attribute((W, "val"))) == Some("distribute") {
            info["distribute"] = json!(true);
        }
    }
    info
}

// When there is no live character-unit snapshot (notably for styles), a
// change to the exported physical value takes precedence over the old unit.
fn unchanged_format(old: Node, new: Node) -> Value {
    let mut fmt = formatting(old);
    if fmt.as_object().is_some_and(|o| o.is_empty()) {
        return fmt;
    }
    let new_pr = child(new, "pPr");
    let before = child(old, "pPr").and_then(|pr| child(pr, "ind"));
    let after = new_pr.and_then(|pr| child(pr, "ind"));
    for (key, physical) in UNITS
        .into_iter()
        .zip(["firstLine", "hanging", "left", "right"])
    {
        let length = |ind: Node| {
            ind.attribute((W, physical))
                .and_then(|v| v.parse::<i32>().ok())
        };
        if before.and_then(length) == after.and_then(length) {
            continue;
        }
        if matches!(physical, "firstLine" | "hanging") {
            fmt["firstLineChars"] = Value::Null;
            fmt["hangingChars"] = Value::Null;
        } else {
            fmt[key] = Value::Null;
        }
    }
    if new_pr
        .and_then(|pr| child(pr, "jc"))
        .and_then(|n| n.attribute((W, "val")))
        .is_some_and(|v| !matches!(v, "both" | "distribute"))
    {
        fmt["distribute"] = json!(false);
    }
    fmt
}

fn normalise_part(xml: &str, seen: &mut HashSet<String>) -> Result<(Option<String>, Value)> {
    let doc = Document::parse(xml).map_err(err)?;
    let mut edits = vec![];
    let root = doc.root_element();
    let mut paragraphs = vec![];
    let mut locks = vec![];
    let mut add_ns = false;
    for (id, p) in indexed(&doc, seen) {
        if para_id(p).as_ref() != Some(&id) {
            if let Some(a) = p.attribute_node((W14, "paraId")) {
                edits.push((a.range_value(), id.clone()));
            } else {
                add_ns = true;
                insert(&mut edits, after_name(p), format!(" w14:paraId=\"{id}\""));
            }
        }
        let mut fmt = formatting(p);
        if fmt.as_object().is_some_and(|o| !o.is_empty()) {
            fmt["id"] = json!(id);
            paragraphs.push(fmt);
        }
        let indexes: Vec<_> = fields(p)
            .enumerate()
            .filter(|(_, f)| matches!(f.attribute((W, "fldLock")), Some("1" | "true" | "on")))
            .map(|(i, _)| i)
            .collect();
        if !indexes.is_empty() {
            locks.push(json!({"id":id,"indexes":indexes}));
        }
    }
    if add_ns && root.lookup_namespace_uri(Some("w14")).is_none() {
        insert(
            &mut edits,
            after_name(root),
            format!(" xmlns:w14=\"{W14}\""),
        );
    }
    // The SDK only recognises a complex TOC. Preserve its original switches and result.
    for field in doc.descendants().filter(|n| toc(*n)) {
        let code = field.attribute((W, "instr")).unwrap_or_default();
        let locked = if matches!(field.attribute((W, "fldLock")), Some("1" | "true" | "on")) {
            " w:fldLock=\"true\""
        } else {
            ""
        };
        let value = field.children().map(raw).collect::<String>();
        let tag = format!(
            r#"<w:r><w:fldChar w:fldCharType="begin"{locked}/></w:r><w:r><w:instrText xml:space="preserve">{}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>{value}<w:r><w:fldChar w:fldCharType="end"/></w:r>"#,
            escape(code)
        );
        edits.push((field.range(), tag));
    }
    // Feed the base characters even to converters that skip ruby runs.
    // Retain the full original annotation only in the source package.
    for ruby in doc.descendants().filter(|n| n.has_tag_name((W, "ruby"))) {
        if ruby.ancestors().any(toc) {
            continue;
        }
        if let Some(base) = child(ruby, "rubyBase") {
            let text = visible(base);
            if !text.is_empty() {
                edits.push((
                    ruby.range(),
                    format!(r#"<w:t xml:space="preserve">{}</w:t>"#, escape(&text)),
                ));
            }
        }
    }
    if !edits.is_empty() && root.lookup_namespace_uri(Some("w")).is_none() {
        insert(&mut edits, after_name(root), format!(" xmlns:w=\"{W}\""));
    }
    Ok((
        apply(xml, edits)?,
        json!({"paragraphs":paragraphs,"locks":locks}),
    ))
}

// The SDK includes header/footer paragraphs in GetAllParagraphs, but renames
// their XML parts when saving. Allocate IDs across all parts in a stable order.
fn stories(zip: &ZipArchive<Cursor<&[u8]>>) -> Vec<String> {
    let mut names: Vec<_> = zip
        .file_names()
        .filter(|name| {
            name.strip_prefix("word/header")
                .or_else(|| name.strip_prefix("word/footer"))
                .and_then(|s| s.strip_suffix(".xml"))
                .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(str::to_owned)
        .collect();
    names.sort();
    names.insert(0, DOC.to_owned());
    names
}

pub fn for_editor(bytes: &[u8]) -> Result<(Vec<u8>, Value)> {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(err)?;
    let mut seen = HashSet::new();
    let mut parts = HashMap::new();
    let mut props = json!({"paragraphs": [], "locks": []});
    for name in stories(&zip) {
        let (updated, mut metadata) = normalise_part(&read(&mut zip, &name)?, &mut seen)?;
        if let Some(xml) = updated {
            parts.insert(name, xml);
        }
        for key in ["paragraphs", "locks"] {
            props[key]
                .as_array_mut()
                .unwrap()
                .append(metadata[key].as_array_mut().unwrap());
        }
    }
    Ok((crate::office_zip::replace_from(bytes, parts)?, props))
}

fn restore_format(p: Node, fmt: &Value, edits: &mut Edits) -> Result<()> {
    let pr = child(p, "pPr");
    let mut new_ind = String::new();
    for key in UNITS {
        let Some(count) = fmt[key].as_i64() else {
            continue;
        };
        if count == 0 {
            continue;
        }
        if !(-1000000..=1000000).contains(&count) {
            return Err("字符缩进值超出范围".into());
        }
        if let Some(ind) = pr.and_then(|pr| child(pr, "ind")) {
            attr(edits, ind, key, &count.to_string());
        } else {
            new_ind.push_str(&format!(" w:{key}=\"{count}\""));
        }
    }
    let mut additions = String::new();
    if !new_ind.is_empty() {
        additions.push_str(&format!("<w:ind{new_ind}/>"));
    }
    if fmt["distribute"] == true {
        if let Some(jc) = pr.and_then(|pr| child(pr, "jc")) {
            attr(edits, jc, "val", "distribute");
        } else {
            additions.push_str(r#"<w:jc w:val="distribute"/>"#);
        }
    }
    if additions.is_empty() {
        return Ok(());
    }
    // The converter drops empty property groups, including styles whose only
    // indent was a character count without a physical fallback.
    if let Some(pr) = pr {
        if raw(pr).ends_with("/>") {
            edits.push((
                pr.range().end - 2..pr.range().end,
                format!(">{additions}</w:pPr>"),
            ));
        } else {
            let end = child(pr, "jc")
                .or_else(|| child(pr, "rPr"))
                .or_else(|| child(pr, "sectPr"))
                .map(|n| n.range().start)
                .or_else(|| raw(pr).rfind("</").map(|i| pr.range().start + i))
                .ok_or("段落缩进无法保留")?;
            insert(edits, end, additions);
        }
    } else {
        let group = format!("<w:pPr>{additions}</w:pPr>");
        if raw(p).ends_with("/>") {
            let name = p.tag_name().name();
            edits.push((
                p.range().end - 2..p.range().end,
                format!(">{group}</w:{name}>"),
            ));
        } else if p.has_tag_name((W, "style")) {
            let end = child(p, "rPr")
                .map(|n| n.range().start)
                .or_else(|| raw(p).rfind("</").map(|i| p.range().start + i))
                .ok_or("样式缩进无法保留")?;
            insert(edits, end, group);
        } else {
            insert(
                edits,
                p.range().start + raw(p).find('>').ok_or("段落标记无效")? + 1,
                group,
            );
        }
    }
    Ok(())
}

fn visible(p: Node) -> String {
    p.descendants()
        .filter(|n| n.has_tag_name((W, "t")) && !n.ancestors().any(|a| a.has_tag_name((W, "rt"))))
        .filter_map(|n| n.text())
        .collect()
}

// A text box can include whole paragraphs inside a run of the outer paragraph.
// Account for each piece of text once, including runs with several ruby bases.
fn segments<'a, 'b>(p: Node<'a, 'b>) -> impl Iterator<Item = Node<'a, 'b>> {
    p.descendants().filter(move |n| {
        (n.has_tag_name((W, "t")) || n.has_tag_name((W, "ruby")))
            && n.ancestors()
                .skip(1)
                .find(|a| a.has_tag_name((W, "p")) || a.has_tag_name((W, "ruby")))
                == Some(p)
    })
}

fn restore_marks(old: Node, new: Node, edits: &mut Edits) -> Result<()> {
    if !old
        .descendants()
        .any(|n| n.has_tag_name((W, "ruby")) || n.has_tag_name((W, "em")))
    {
        return Ok(());
    }
    let source = segments(old).map(visible).collect::<String>();
    let output = segments(new).map(visible).collect::<String>();
    let prefix = source
        .bytes()
        .zip(output.bytes())
        .take_while(|(x, y)| x == y)
        .count();
    let suffix = source
        .bytes()
        .rev()
        .zip(output.bytes().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let mut marks = vec![];
    let mut offset = 0;
    for segment in segments(old) {
        let len = visible(segment).len();
        let mark = if segment.has_tag_name((W, "ruby")) {
            Some(segment)
        } else {
            segment
                .parent()
                .and_then(|run| child(run, "rPr"))
                .and_then(|pr| child(pr, "em"))
        };
        if let Some(mark) = mark {
            if len > 0 {
                let start = if offset + len <= prefix {
                    offset
                } else if offset >= source.len() - suffix {
                    output.len() - (source.len() - offset)
                } else {
                    // Never put deleted text back or guess between identical readings.
                    let mut found = output
                        .match_indices(&source[offset..offset + len])
                        .filter(|(at, _)| *at >= prefix && *at + len <= output.len() - suffix);
                    let Some((start, _)) = found.next() else {
                        offset += len;
                        continue;
                    };
                    if found.next().is_some() {
                        return Err("无法确定拼音或着重号的位置，请检查该段文字。".into());
                    }
                    start
                };
                if marks
                    .last()
                    .is_some_and(|(span, _): &(Range<usize>, Node)| span.end > start)
                {
                    return Err("无法确定拼音或着重号的位置，请检查该段文字。".into());
                }
                marks.push((start..start + len, mark));
            }
        }
        offset += len;
    }
    let mut offset = 0;
    for text in segments(new) {
        let start = offset;
        offset += visible(text).len();
        if start == offset || !text.has_tag_name((W, "t")) {
            continue;
        }
        let Some(run) = text.parent().filter(|r| r.has_tag_name((W, "r"))) else {
            continue;
        };
        let first_mark = marks.partition_point(|(span, _)| span.end <= start);
        let mut matching = marks[first_mark..]
            .iter()
            .take_while(|(span, _)| span.start < offset)
            .peekable();
        if matching.peek().is_none() {
            continue;
        }
        // Split only the affected text node. Tabs, breaks, fields and nested
        // text boxes stay in their original order, with their own markup.
        let props = child(run, "rPr");
        let pr = props.map(raw).unwrap_or_default();
        let open = &raw(run)[..run.first_child().unwrap().range().start - run.range().start];
        let mut range = text.range();
        let first = !text
            .prev_siblings()
            .skip(1)
            .any(|n| n.is_element() && !n.has_tag_name((W, "rPr")));
        if first {
            if let Some(props) = props {
                range.start = props.range().start;
            }
        }
        let mut split = String::new();
        let mut current = (!first).then(|| pr.to_owned());
        let mut emit = |next: &str, content: &str| {
            if current.as_deref() != Some(next) {
                if current.is_some() {
                    split.push_str("</w:r>");
                    split.push_str(open);
                }
                split.push_str(next);
                current = Some(next.to_owned());
            }
            split.push_str(content);
        };
        let plain = |s: &str| format!(r#"<w:t xml:space="preserve">{}</w:t>"#, escape(s));
        let mut at = start;
        for (span, mark) in matching {
            if at < span.start {
                emit(pr, &plain(&output[at..span.start]));
            }
            let end = span.end.min(offset);
            if mark.has_tag_name((W, "ruby")) {
                if span.start >= start {
                    emit(pr, raw(*mark));
                }
            } else {
                let marked = if props.and_then(|p| child(p, "em")).is_some() {
                    pr.to_owned()
                } else if let Some(empty) = pr.strip_suffix("/>") {
                    format!("{empty}>{}</w:rPr>", raw(*mark))
                } else if let Some(pos) = pr.rfind("</") {
                    format!("{}{}{}", &pr[..pos], raw(*mark), &pr[pos..])
                } else {
                    format!("<w:rPr>{}</w:rPr>", raw(*mark))
                };
                emit(&marked, &plain(&output[span.start.max(start)..end]));
            }
            at = end;
        }
        if at < offset {
            emit(pr, &plain(&output[at..offset]));
        } else if text.next_siblings().skip(1).any(|n| n.is_element()) {
            emit(pr, "");
        }
        edits.push((range, split));
    }
    Ok(())
}

fn merge_styles(old: &str, new: &str) -> Result<Option<String>> {
    let original = Document::parse(old).map_err(err)?;
    let exported = Document::parse(new).map_err(err)?;
    let mut edits = vec![];
    let by_id: HashMap<_, _> = original
        .descendants()
        .filter(|n| n.has_tag_name((W, "style")))
        .filter_map(|n| Some((n.attribute((W, "styleId"))?, n)))
        .collect();
    for style in exported
        .descendants()
        .filter(|n| n.has_tag_name((W, "style")))
    {
        if let Some(old) = style.attribute((W, "styleId")).and_then(|id| by_id.get(id)) {
            restore_format(style, &unchanged_format(*old, style), &mut edits)?;
        }
    }
    apply(new, edits)
}

fn restore_fields(old: Node, new: Node, edits: &mut Edits) {
    let keys = ["fldLock", "dirty"];
    if !fields(old).any(|n| keys.iter().any(|&k| n.has_attribute((W, k)))) {
        return;
    }
    let after = by_instruction(new);
    for (code, before) in by_instruction(old) {
        let Some(matches) = after.get(&code).filter(|v| v.len() == before.len()) else {
            continue;
        };
        for (from, &to) in before.into_iter().zip(matches) {
            for key in keys {
                if let Some(value) = from
                    .attribute((W, key))
                    .filter(|_| !to.has_attribute((W, key)))
                {
                    attr(edits, to, key, value);
                }
            }
        }
    }
}

fn snapshot_map(snapshot: &Value) -> Result<HashMap<&str, &Value>> {
    Ok(snapshot
        .as_array()
        .ok_or("段落信息无效")?
        .iter()
        .filter_map(|v| Some((v["id"].as_str()?, v)))
        .collect())
}

fn merge_part(
    prior: &HashMap<String, Node>,
    new: &str,
    current: &HashMap<&str, &Value>,
) -> Result<Option<String>> {
    let exported = Document::parse(new).map_err(err)?;
    let mut edits = vec![];
    for p in exported.descendants().filter(|n| n.has_tag_name((W, "p"))) {
        let Some(id) = para_id(p) else { continue };
        let before = prior.get(&id);
        if let Some(fmt) = current.get(id.as_str()) {
            restore_format(p, fmt, &mut edits)?;
        } else if let Some(old) = before {
            restore_format(p, &unchanged_format(*old, p), &mut edits)?;
        }
        if let Some(old) = before {
            restore_fields(*old, p, &mut edits);
            restore_marks(*old, p, &mut edits)?;
        }
    }
    apply(new, edits)
}

pub fn restore(original: &[u8], exported: Vec<u8>, snapshot: &Value) -> Result<Vec<u8>> {
    let mut from = ZipArchive::new(Cursor::new(original)).map_err(err)?;
    let mut to = ZipArchive::new(Cursor::new(exported.as_slice())).map_err(err)?;
    let mut parts = HashMap::new();
    if from.index_for_name(STYLES).is_some() && to.index_for_name(STYLES).is_some() {
        if let Some(xml) = merge_styles(&read(&mut from, STYLES)?, &read(&mut to, STYLES)?)? {
            parts.insert(STYLES.to_owned(), xml);
        }
    }
    {
        let current = snapshot_map(snapshot)?;
        let xml = stories(&from)
            .into_iter()
            .map(|name| read(&mut from, &name))
            .collect::<Result<Vec<_>>>()?;
        let documents = xml
            .iter()
            .map(|text| Document::parse(text).map_err(err))
            .collect::<Result<Vec<_>>>()?;
        let mut seen = HashSet::new();
        let prior = documents
            .iter()
            .flat_map(|doc| indexed(doc, &mut seen))
            .collect();
        for name in stories(&to) {
            if let Some(xml) = merge_part(&prior, &read(&mut to, &name)?, &current)? {
                parts.insert(name, xml);
            }
        }
    }
    for xml in parts.values() {
        Document::parse(xml).map_err(err)?;
    }
    replace(exported, parts)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn indexed<'a, 'b>(doc: &'a Document<'b>) -> Vec<(String, Node<'a, 'b>)> {
        super::indexed(doc, &mut HashSet::new())
    }

    fn normalise(xml: &str) -> Result<(Option<String>, Value)> {
        normalise_part(xml, &mut HashSet::new())
    }

    fn merge(old: &str, new: &str, snapshot: &Value, styles: bool) -> Result<Option<String>> {
        if styles {
            return merge_styles(old, new);
        }
        let old = Document::parse(old).unwrap();
        merge_part(
            &indexed(&old).into_iter().collect(),
            new,
            &snapshot_map(snapshot)?,
        )
    }

    fn doc(body: &str) -> String {
        format!(
            r#"<w:document xmlns:w="{W}" xmlns:w14="{W14}"><w:body>{body}</w:body></w:document>"#
        )
    }

    #[test]
    fn preserves_units_by_id_after_reorder_and_respects_ruler_override() {
        let old = doc(
            r#"<w:p w14:paraId="00000011"><w:pPr><w:ind w:firstLineChars="200" w:firstLine="480"/></w:pPr></w:p><w:p w14:paraId="00000012"><w:pPr><w:ind w:hangingChars="150" w:leftChars="200" w:rightChars="100"/><w:jc w:val="distribute"/></w:pPr></w:p>"#,
        );
        let new = doc(
            r#"<w:p w14:paraId="00000012"><w:pPr><w:ind w:hanging="330"/><w:jc w:val="both"/></w:pPr></w:p><w:p w14:paraId="00000011"><w:pPr><w:ind w:firstLine="720"/></w:pPr></w:p>"#,
        );
        let (_, props) = normalise(&old).unwrap();
        let result = merge(&old, &new, &props["paragraphs"], false)
            .unwrap()
            .unwrap();
        let updated = Document::parse(&result).unwrap();
        let rows = indexed(&updated);
        assert_eq!(
            formatting(rows[0].1),
            json!({"leftChars":200,"rightChars":100,"hangingChars":150,"distribute":true})
        );
        assert_eq!(formatting(rows[1].1)["firstLineChars"], 200);
        let revised = merge(
            &old,
            &new,
            &json!([{"id":"00000011","firstLineChars":0}]),
            false,
        )
        .unwrap()
        .unwrap();
        assert!(!revised.contains("firstLineChars"));
    }

    #[test]
    fn preserves_character_only_styles_when_export_omits_paragraph_properties() {
        let old = doc(
            r#"<w:style w:styleId="Body"><w:pPr><w:ind w:firstLineChars="200"/><w:jc w:val="distribute"/></w:pPr></w:style>"#,
        );
        for body in ["", "<w:pPr/>", "<w:pPr><w:spacing/></w:pPr>"] {
            let new = doc(&format!(
                r#"<w:style w:styleId="Body">{body}<w:rPr/></w:style>"#
            ));
            let out = merge(&old, &new, &json!([]), true).unwrap().unwrap();
            let xml = Document::parse(&out).unwrap();
            let style = xml
                .descendants()
                .find(|n| n.has_tag_name((W, "style")))
                .unwrap();
            assert_eq!(
                formatting(style),
                json!({"firstLineChars":200,"distribute":true})
            );
            assert!(out.find("<w:ind").unwrap() < out.find("<w:rPr").unwrap());
        }
    }

    #[test]
    fn recognise_locked_simple_toc_and_keep_cached_result() {
        let old = doc(
            r#"<w:p><w:fldSimple w:instr=" TOC \o &quot;1-3&quot; \h " w:fldLock="true"><w:r><w:t>旧目录</w:t></w:r></w:fldSimple></w:p>"#,
        );
        let (xml, info) = normalise(&old).unwrap();
        let xml = xml.unwrap();
        assert!(xml.contains("旧目录") && !xml.contains("fldSimple"));
        assert_eq!(info["locks"][0]["indexes"], json!([0]));
        assert_eq!(
            Document::parse(&xml)
                .unwrap()
                .descendants()
                .filter(|n| n.has_tag_name((W, "fldChar")))
                .count(),
            3
        );
        let restored = merge(
            &old,
            &xml.replace(" w:fldLock=\"true\"", ""),
            &json!([]),
            false,
        )
        .unwrap()
        .unwrap();
        assert!(restored.contains("w:fldLock=\"true\""));
    }

    #[test]
    fn ruby_inside_run_keeps_adjacent_text() {
        let old = doc(
            r#"<w:p><w:r><w:t>甲</w:t><w:ruby><w:rt><w:r><w:t>yǐ</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>乙</w:t></w:r></w:rubyBase></w:ruby><w:t>丙</w:t></w:r></w:p>"#,
        );
        let new = doc(r#"<w:p w14:paraId="60000001"><w:r><w:t>甲乙丙</w:t></w:r></w:p>"#);
        let result = merge(&old, &new, &json!([]), false).unwrap().unwrap();
        assert_eq!(
            visible(Document::parse(&result).unwrap().root_element()),
            "甲乙丙"
        );
        assert!(result.contains("yǐ"));
    }

    #[test]
    fn ruby_and_emphasis_survive_coalesced_runs_and_prefix_edit() {
        let old = doc(
            r#"<w:p><w:r><w:ruby><w:rt><w:r><w:t>hàn</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>汉</w:t></w:r></w:rubyBase></w:ruby></w:r><w:r><w:rPr><w:em w:val="dot"/></w:rPr><w:t>字</w:t></w:r></w:p>"#,
        );
        let (prepared, _) = normalise(&old).unwrap();
        assert!(!prepared.unwrap().contains("hàn"));
        let new = doc(r#"<w:p w14:paraId="60000001"><w:r><w:t>中文汉字</w:t></w:r></w:p>"#);
        let result = merge(&old, &new, &json!([]), false).unwrap().unwrap();
        assert!(result.contains("hàn") && result.contains("w:em "));
        assert_eq!(
            visible(Document::parse(&result).unwrap().root_element()),
            "中文汉字"
        );
    }

    #[test]
    fn emphasis_survives_tabs_breaks_and_new_run_formatting() {
        let body = r#"<w:p w14:paraId="60000001"><w:r w:rsidR="00000011"><w:rPr w:rsidRPr="00000012"><w:b/><w:em w:val="dot"/></w:rPr><w:t>甲</w:t><w:tab/><w:t>乙</w:t><w:br/><w:t>丙</w:t></w:r></w:p>"#;
        let old = doc(body);
        let new = doc(&body
            .replace(r#"<w:em w:val="dot"/>"#, "")
            .replace("<w:b/>", "<w:i/>"));
        let result = merge(&old, &new, &json!([]), false).unwrap().unwrap();
        let xml = Document::parse(&result).unwrap();
        let p = indexed(&xml)[0].1;
        assert_eq!(visible(p), "甲乙丙");
        assert_eq!(result.matches("<w:tab/>").count(), 1);
        assert_eq!(result.matches("<w:br/>").count(), 1);
        for t in segments(p) {
            let run = t.parent().unwrap();
            assert_eq!(run.attribute((W, "rsidR")), Some("00000011"));
            let pr = child(run, "rPr").unwrap();
            assert!(child(pr, "em").is_some() && child(pr, "i").is_some());
        }
    }

    #[test]
    fn deleting_annotated_text_does_not_move_ruby_to_another_occurrence() {
        let old = doc(
            r#"<w:p><w:r><w:t>先</w:t><w:ruby><w:rt><w:r><w:t>háng</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>行</w:t></w:r></w:rubyBase></w:ruby><w:t>，再行走</w:t></w:r></w:p>"#,
        );
        let new = doc(r#"<w:p w14:paraId="60000001"><w:r><w:t>先，再行走</w:t></w:r></w:p>"#);
        assert!(merge(&old, &new, &json!([]), false).unwrap().is_none());
    }

    #[test]
    fn nested_field_locks_follow_instructions_after_insertion() {
        let begin = r#"<w:r><w:fldChar w:fldCharType="begin"/></w:r>"#;
        let end = r#"<w:r><w:fldChar w:fldCharType="end"/></w:r>"#;
        let code = |s: &str| format!("<w:r><w:instrText>{s}</w:instrText></w:r>");
        let nested = format!("{begin}{}{begin}{}{end}{end}", code("IF"), code("PAGE"));
        let old = doc(&format!(
            "<w:p>{}</w:p>",
            nested.replace(
                &format!("{begin}{}", code("PAGE")),
                &format!(
                    "{}{}",
                    begin.replace("/>", r#" w:fldLock="true"/>"#),
                    code("PAGE")
                )
            )
        ));
        let new = doc(&format!(
            r#"<w:p w14:paraId="60000001">{begin}{}{end}{nested}</w:p>"#,
            code("DATE")
        ));
        let result = merge(&old, &new, &json!([]), false).unwrap().unwrap();
        let xml = Document::parse(&result).unwrap();
        assert_eq!(
            fields(indexed(&xml)[0].1)
                .map(|f| f.attribute((W, "fldLock")))
                .collect::<Vec<_>>(),
            [None, None, Some("true")]
        );
    }

    #[test]
    fn changing_style_indent_or_alignment_supersedes_legacy_units() {
        let old = doc(
            r#"<w:style w:styleId="Body"><w:pPr><w:ind w:firstLineChars="200" w:firstLine="480" w:left="100" w:leftChars="100"/><w:jc w:val="distribute"/></w:pPr></w:style>"#,
        );
        let new = doc(
            r#"<w:style w:styleId="Body"><w:pPr><w:ind w:firstLine="720" w:left="100"/><w:jc w:val="right"/></w:pPr></w:style>"#,
        );
        let result = merge(&old, &new, &json!([]), true).unwrap().unwrap();
        assert!(result.contains("leftChars") && result.contains("right"));
        assert!(!result.contains("firstLineChars") && !result.contains("distribute"));
    }

    #[test]
    fn header_and_footer_follow_paragraph_ids_when_converter_renumbers_parts() {
        use std::io::Write;
        use zip::{write::SimpleFileOptions, ZipWriter};
        let package = |parts: [(&str, &str); 3]| {
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            for (path, text) in parts {
                zip.start_file(path, SimpleFileOptions::default()).unwrap();
                zip.write_all(text.as_bytes()).unwrap();
            }
            zip.finish().unwrap().into_inner()
        };
        let body = doc(r#"<w:p w14:paraId="00000011"><w:r><w:t>正文</w:t></w:r></w:p>"#);
        let header = format!(
            r#"<w:hdr xmlns:w="{W}" xmlns:w14="{W14}"><w:p w14:paraId="00000011"><w:pPr><w:ind w:leftChars="100"/></w:pPr><w:r><w:rPr><w:em w:val="dot"/></w:rPr><w:t>页眉</w:t></w:r></w:p></w:hdr>"#
        );
        let footer = format!(
            r#"<w:ftr xmlns:w="{W}"><w:p><w:r><w:fldChar w:fldCharType="begin" w:fldLock="true"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>"#
        );
        let old = package([
            (DOC, &body),
            ("word/header7.xml", &header),
            ("word/footer2.xml", &footer),
        ]);
        let (prepared, props) = for_editor(&old).unwrap();
        assert_eq!(props["paragraphs"][0]["leftChars"], 100);
        assert_ne!(props["paragraphs"][0]["id"], "00000011");
        assert_ne!(props["paragraphs"][0]["id"], props["locks"][0]["id"]);
        let mut zip = ZipArchive::new(Cursor::new(prepared.as_slice())).unwrap();
        let header = read(&mut zip, "word/header7.xml")
            .unwrap()
            .replace(r#" w:leftChars="100""#, "")
            .replace(r#"<w:em w:val="dot"/>"#, "");
        let footer = read(&mut zip, "word/footer2.xml")
            .unwrap()
            .replace(r#" w:fldLock="true""#, "");
        let exported = package([
            (DOC, &body),
            ("word/header1.xml", &header),
            ("word/footer1.xml", &footer),
        ]);
        let output = restore(&old, exported, &props["paragraphs"]).unwrap();
        let mut zip = ZipArchive::new(Cursor::new(output.as_slice())).unwrap();
        assert_eq!(read(&mut zip, DOC).unwrap(), body);
        let header = read(&mut zip, "word/header1.xml").unwrap();
        assert!(header.contains("leftChars") && header.contains("w:em"));
        assert!(read(&mut zip, "word/footer1.xml")
            .unwrap()
            .contains("fldLock"));
    }
}
