//! Represent a uniform worksheet tail with column defaults and explicit exceptions.
use quick_xml::{
    events::{BytesEnd, BytesStart, Event},
    Reader, Writer,
};
use std::io::Write;

const MAX_ROW: u32 = 1_048_576;
const MAX_COL: u16 = 16_384;

fn num<T: std::str::FromStr>(bytes: &[u8]) -> Option<T> {
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

fn attr(tag: &BytesStart<'_>, key: &[u8]) -> Option<Option<Vec<u8>>> {
    Some(
        tag.try_get_attribute(key)
            .ok()?
            .map(|a| a.value.into_owned()),
    )
}

// Keep existing attributes, including escapes, when splitting/rebuilding tags.
fn without(tag: &BytesStart<'_>, keys: &[&[u8]]) -> Option<BytesStart<'static>> {
    let mut out = BytesStart::new(std::str::from_utf8(tag.name().as_ref()).ok()?.to_owned());
    for item in tag.attributes() {
        let a = item.ok()?;
        if !keys.contains(&a.key.as_ref()) {
            if a.value.contains(&b'"') {
                return None;
            }
            out.push_attribute(a);
        }
    }
    Some(out)
}

fn set_num(tag: &mut BytesStart<'_>, key: &str, value: impl ToString) {
    tag.push_attribute((key, value.to_string().as_str()));
}

fn name(mut col: u16) -> String {
    let mut chars = [0; 3];
    let mut pos = chars.len();
    while col > 0 {
        col -= 1;
        pos -= 1;
        chars[pos] = b'A' + (col % 26) as u8;
        col /= 26;
    }
    String::from_utf8(chars[pos..].to_vec()).unwrap()
}

fn col_number(cell: &[u8], row: u32) -> Option<u16> {
    let n = cell.iter().take_while(|c| c.is_ascii_uppercase()).count();
    if !(1..=3).contains(&n) || num::<u32>(&cell[n..])? != row {
        return None;
    }
    let col = cell[..n]
        .iter()
        .fold(0u32, |c, b| c * 26 + u32::from(b - b'A' + 1));
    (col <= u32::from(MAX_COL)).then_some(col as u16)
}

struct Defaults<'a> {
    // Only the changed columns need exceptions outside the run.
    old: Vec<(u16, u32)>,
    old_height: Option<Vec<u8>>,
    styles: &'a [(u16, u32)],
    next: usize,
}

impl Defaults<'_> {
    fn columns(
        &mut self,
        writer: &mut Writer<Vec<u8>>,
        template: Option<&BytesStart<'_>>,
        lo: u16,
        hi: u16,
    ) -> Option<()> {
        if lo > hi {
            return Some(());
        }
        let Some(&(next, _)) = self.styles.get(self.next) else {
            if let Some(t) = template {
                writer.write_event(Event::Empty(t.borrow())).ok()?;
            }
            return Some(());
        };
        if next > hi {
            if let Some(t) = template {
                writer.write_event(Event::Empty(t.borrow())).ok()?;
            }
            return Some(());
        }
        let mut base = BytesStart::new("col");
        let mut original = 0;
        if let Some(t) = template {
            for a in t.attributes() {
                if !matches!(
                    a.ok()?.key.as_ref(),
                    b"min"
                        | b"max"
                        | b"width"
                        | b"style"
                        | b"hidden"
                        | b"bestFit"
                        | b"customWidth"
                        | b"phonetic"
                        | b"outlineLevel"
                        | b"collapsed"
                ) {
                    return None;
                }
            }
            original = match attr(t, b"style")? {
                Some(v) => num(&v)?,
                None => 0,
            };
            base = without(t, &[b"min", b"max", b"style"])?;
        }
        let mut emit = |a: u16, b: u16, style: u32| -> Option<()> {
            let mut tag = base.to_owned();
            set_num(&mut tag, "min", a);
            set_num(&mut tag, "max", b);
            set_num(&mut tag, "style", style);
            writer.write_event(Event::Empty(tag)).ok()
        };
        let mut start = lo;
        while let Some(&(col, style)) = self.styles.get(self.next) {
            if col > hi {
                break;
            }
            if col < start {
                return None;
            }
            if template.is_some() && start < col {
                emit(start, col - 1, original)?;
            }
            emit(col, col, style)?;
            if style != original {
                self.old.push((col, original));
            }
            self.next += 1;
            start = col + 1;
        }
        if template.is_some() && start <= hi {
            emit(start, hi, original)?;
        }
        Some(())
    }

    fn header(
        &mut self,
        header: &[u8],
        height: Option<&[u8]>,
        out: &mut Writer<Vec<u8>>,
    ) -> Option<()> {
        let mut reader = Reader::from_reader(header);
        let mut depth = 0;
        let mut seen_cols = false;
        let mut in_cols = false;
        let mut format = false;
        let mut end = 0u16;
        loop {
            let event = reader.read_event().ok()?;
            match &event {
                Event::Start(e) if depth == 0 && e.name().as_ref() != b"worksheet" => return None,
                Event::Empty(e) if depth == 1 && e.name().as_ref() == b"dimension" => {
                    // Optional cached range; readers derive the new range from the cells.
                    continue;
                }
                Event::Empty(e) if depth == 1 && e.name().as_ref() == b"sheetFormatPr" => {
                    if format || matches!(attr(e, b"zeroHeight")?.as_deref(), Some(b"1" | b"true"))
                    {
                        return None;
                    }
                    format = true;
                    if let Some(h) = height {
                        let orig = attr(e, b"defaultRowHeight")??;
                        let old = num::<f64>(&orig)?;
                        let new = num::<f64>(h)?;
                        if !old.is_finite() || !new.is_finite() || !(0.0..=409.5).contains(&new) {
                            return None;
                        }
                        if old != new {
                            self.old_height = Some(orig);
                            let mut t = without(e, &[b"defaultRowHeight"])?;
                            t.push_attribute((b"defaultRowHeight".as_slice(), h));
                            out.write_event(Event::Empty(t)).ok()?;
                            continue;
                        }
                    }
                }
                Event::Start(e) if depth == 1 && e.name().as_ref() == b"cols" => {
                    if seen_cols {
                        return None;
                    }
                    in_cols = true;
                    seen_cols = true;
                }
                Event::Empty(e) if in_cols && e.name().as_ref() == b"col" => {
                    let lo = num(&attr(e, b"min")??)?;
                    let hi = num(&attr(e, b"max")??)?;
                    if lo <= end || hi < lo || hi > MAX_COL {
                        return None;
                    }
                    self.columns(out, None, end + 1, lo - 1)?;
                    self.columns(out, Some(e), lo, hi)?;
                    end = hi;
                    continue;
                }
                Event::End(e) if in_cols && e.name().as_ref() == b"cols" => {
                    self.columns(out, None, end + 1, MAX_COL)?;
                    in_cols = false;
                }
                Event::Text(t) if in_cols && t.iter().all(u8::is_ascii_whitespace) => {}
                _ if in_cols => return None,
                Event::Start(e) if depth == 1 && e.name().as_ref() == b"sheetData" => {
                    if !format || reader.buffer_position() != header.len() as u64 {
                        return None;
                    }
                    if !seen_cols && !self.styles.is_empty() {
                        out.write_event(Event::Start(BytesStart::new("cols")))
                            .ok()?;
                        self.columns(out, None, 1, MAX_COL)?;
                        out.write_event(Event::End(BytesEnd::new("cols"))).ok()?;
                    }
                    out.write_event(event).ok()?;
                    return Some(());
                }
                Event::Eof | Event::DocType(_) => return None,
                _ => {}
            }
            match &event {
                Event::Start(_) => depth += 1,
                Event::End(_) => depth -= 1,
                _ => {}
            }
            out.write_event(event).ok()?;
        }
    }

    fn missing_cell(&self, out: &mut Writer<Vec<u8>>, index: usize, row: u32) -> Option<()> {
        let (col, style) = self.old[index];
        write!(out.get_mut(), "<c r=\"{}{row}\" s=\"{style}\"/>", name(col)).ok()
    }

    fn blank(&self, out: &mut Writer<Vec<u8>>, row: u32) -> Option<()> {
        if self.old.is_empty() && self.old_height.is_none() {
            return Some(());
        }
        let mut t = BytesStart::new("row");
        set_num(&mut t, "r", row);
        if let Some(h) = &self.old_height {
            t.push_attribute((b"ht".as_slice(), h.as_slice()));
        }
        out.write_event(Event::Start(t)).ok()?;
        for i in 0..self.old.len() {
            self.missing_cell(out, i, row)?;
        }
        out.write_event(Event::End(BytesEnd::new("row"))).ok()
    }

    fn prefix(&self, bytes: &[u8], first: u32, out: &mut Writer<Vec<u8>>) -> Option<()> {
        let mut reader = Reader::from_reader(bytes);
        let mut previous = 0;
        loop {
            let event = reader.read_event().ok()?;
            let empty = matches!(event, Event::Empty(_));
            let row_tag = match event {
                Event::Start(e) | Event::Empty(e) if e.name().as_ref() == b"row" => e,
                Event::Text(t) if t.iter().all(u8::is_ascii_whitespace) => continue,
                Event::Eof => break,
                _ => return None,
            };
            let row = num(&attr(&row_tag, b"r")??)?;
            if row <= previous || row >= first {
                return None;
            }
            for n in previous + 1..row {
                self.blank(out, n)?;
            }
            previous = row;
            let custom = attr(&row_tag, b"s")?.is_some()
                || matches!(
                    attr(&row_tag, b"customFormat")?.as_deref(),
                    Some(b"true" | b"1")
                );
            let mut t = without(&row_tag, &[b"spans"])?;
            if let Some(h) = &self.old_height {
                if attr(&row_tag, b"ht")?.is_none() {
                    t.push_attribute((b"ht".as_slice(), h.as_slice()));
                }
            }
            out.write_event(Event::Start(t)).ok()?;
            let mut next = 0;
            let mut prev_col = 0;
            while !empty {
                let event = reader.read_event().ok()?;
                let paired = matches!(event, Event::Start(_));
                let cell = match event {
                    Event::Start(c) | Event::Empty(c) if c.name().as_ref() == b"c" => c,
                    Event::End(e) if e.name().as_ref() == b"row" => break,
                    Event::Text(t) if t.iter().all(u8::is_ascii_whitespace) => continue,
                    _ => return None,
                };
                let col = col_number(&attr(&cell, b"r")??, row)?;
                if col <= prev_col {
                    return None;
                }
                prev_col = col;
                while next < self.old.len() && self.old[next].0 < col {
                    if custom {
                        return None;
                    }
                    self.missing_cell(out, next, row)?;
                    next += 1;
                }
                let mut c = cell;
                if next < self.old.len() && self.old[next].0 == col {
                    if attr(&c, b"s")?.is_none() {
                        // A column style supplies defaults for unallocated cells.
                        // Readers can differ on allocated cells without an s attribute.
                        if custom || self.old[next].1 != 0 {
                            return None;
                        }
                        set_num(&mut c, "s", 0);
                    }
                    next += 1;
                }
                if paired {
                    let start = reader.buffer_position() as usize;
                    reader.read_to_end(c.name()).ok()?;
                    out.write_event(Event::Start(c)).ok()?;
                    out.get_mut()
                        .extend_from_slice(&bytes[start..reader.buffer_position() as usize]);
                } else {
                    out.write_event(Event::Empty(c)).ok()?;
                }
            }
            if custom && next < self.old.len() {
                return None;
            }
            for i in next..self.old.len() {
                self.missing_cell(out, i, row)?;
            }
            out.write_event(Event::End(BytesEnd::new("row"))).ok()?;
        }
        for n in previous + 1..first {
            self.blank(out, n)?;
        }
        Some(())
    }
}

pub fn rewrite(
    header: &[u8],
    kept_rows: &[u8],
    footer: &[u8],
    first: u32,
    last: u32,
    height: Option<&[u8]>,
    styles: &[(u16, u32)],
) -> Option<Vec<u8>> {
    if first == 0
        || first > last
        || last > MAX_ROW
        || styles.len() > 256
        || styles.iter().any(|&(c, _)| c == 0 || c > MAX_COL)
        || !styles.windows(2).all(|pair| pair[0].0 < pair[1].0)
        || !footer.starts_with(b"</sheetData>")
    {
        return None;
    }
    let exceptions = (first - 1 + MAX_ROW - last) as usize;
    if exceptions > 20_000 || exceptions * styles.len() > 500_000 {
        return None;
    }
    let mut out = Writer::new(Vec::new());
    let mut defaults = Defaults {
        old: Vec::new(),
        old_height: None,
        styles,
        next: 0,
    };
    defaults.header(header, height, &mut out)?;
    defaults.prefix(kept_rows, first, &mut out)?;
    for n in last + 1..=MAX_ROW {
        defaults.blank(&mut out, n)?;
    }
    out.get_mut().extend_from_slice(footer);
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &[u8] = br#"<worksheet><dimension ref="A1:D1048575"/><sheetFormatPr defaultRowHeight="13.8"/><cols><col min="1" max="3" width="12" style="2"/></cols><sheetData>"#;
    const FOOTER: &[u8] =
        b"</sheetData><mergeCells count=\"1\"><mergeCell ref=\"A1:B1\"/></mergeCells></worksheet>";

    #[test]
    fn preserves_explicit_cells_implicit_styles_and_outside_rows() {
        let prefix = br#"<row r="2"><c r="A2"><v>10</v></c><c r="B2" s="9"><f>A2+1</f><v>11</v></c><c r="E2"/></row>"#;
        let bytes = rewrite(
            HEADER,
            prefix,
            FOOTER,
            3,
            MAX_ROW - 1,
            Some(b"15.6"),
            &[(2, 15), (4, 10)],
        )
        .unwrap();
        let sheet = std::str::from_utf8(&bytes).unwrap();
        assert!(sheet.contains(r#"<sheetFormatPr defaultRowHeight="15.6"/>"#));
        assert!(sheet.contains(r#"<col width="12" min="1" max="1" style="2"/><col width="12" min="2" max="2" style="15"/><col width="12" min="3" max="3" style="2"/><col min="4" max="4" style="10"/>"#));
        assert!(sheet.contains(r#"<row r="1" ht="13.8"><c r="B1" s="2"/><c r="D1" s="0"/></row>"#));
        assert!(sheet.contains(r#"<row r="2" ht="13.8"><c r="A2"><v>10</v></c><c r="B2" s="9"><f>A2+1</f><v>11</v></c><c r="D2" s="0"/><c r="E2"/></row>"#));
        assert!(sheet.contains(
            r#"<row r="1048576" ht="13.8"><c r="B1048576" s="2"/><c r="D1048576" s="0"/></row>"#
        ));
        assert!(bytes.ends_with(FOOTER));
    }

    #[test]
    fn skips_ambiguous_column_and_row_styles_on_existing_cells() {
        let row = br#"<row r="1"><c r="B1" t="inlineStr"><is><t>X&amp;Y</t></is></c></row>"#;
        assert!(rewrite(HEADER, row, FOOTER, 2, MAX_ROW, None, &[(2, 15)]).is_none());
        let row = br#"<row r="1"><c r="D1" t="inlineStr"><is><t>X&amp;Y</t></is></c></row>"#;
        let sheet = rewrite(HEADER, row, FOOTER, 2, MAX_ROW, None, &[(4, 15)]).unwrap();
        assert!(std::str::from_utf8(&sheet)
            .unwrap()
            .contains(r#"<c r="D1" t="inlineStr" s="0"><is><t>X&amp;Y</t></is></c>"#));
        assert!(rewrite(
            HEADER,
            br#"<row r="1" s="4" customFormat="1"/>"#,
            FOOTER,
            2,
            MAX_ROW,
            None,
            &[(2, 15)]
        )
        .is_none());
    }
}
