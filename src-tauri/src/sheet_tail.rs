use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use std::io::{BufRead, BufReader, Cursor, Read};

const PREFIX: usize = 16 * 1024 * 1024;
const FOOTER: u64 = 4 * 1024 * 1024;
const MAX_ROW: u32 = 1_048_576;
const NS: &[u8] = b"http://schemas.openxmlformats.org/spreadsheetml/2006/main";

fn number(v: &[u8]) -> Option<u32> {
    if v.is_empty() || !v.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(v).ok()?.parse().ok()
}

#[derive(Default, PartialEq)]
struct Style {
    height: Option<Vec<u8>>,
    cells: Vec<(u16, u32)>,
}

fn cell(tag: &BytesStart<'_>, row: u32) -> Option<(u16, u32)> {
    let (mut col, mut style) = (None, None);
    for a in tag.attributes().with_checks(false) {
        let a = a.ok()?;
        let v = a.value.as_ref();
        match a.key.as_ref() {
            b"s" if style.is_none() => style = Some(number(v)?),
            b"r" if col.is_none() => {
                let len = v.iter().take_while(|b| b.is_ascii_uppercase()).count();
                if !(1..=3).contains(&len) || number(&v[len..]) != Some(row) {
                    return None;
                }
                let n = v[..len]
                    .iter()
                    .fold(0u16, |n, &c| n * 26 + u16::from(c - b'A' + 1));
                if n > 16_384 {
                    return None;
                }
                col = Some(n);
            }
            _ => return None,
        }
    }
    Some((col?, style?))
}

// Consume the complete row, including real cells with nested values/formulas.
// Only plain, explicitly addressed empty cells qualify as template formatting.
fn row(
    xml: &mut Reader<&[u8]>,
    tag: &BytesStart<'_>,
    n: u32,
    empty: bool,
) -> Option<Option<Style>> {
    let mut style = Style::default();
    let mut valid = true;
    for a in tag.attributes() {
        let a = a.ok()?;
        match a.key.as_ref() {
            b"r" => {}
            b"spans" if a.value.iter().all(|&b| b.is_ascii_digit() || b == b':') => {}
            b"ht" if a.value.len() <= 32
                && a.value.iter().all(|&b| b.is_ascii_digit() || b == b'.') =>
            {
                style.height = Some(a.value.into_owned())
            }
            _ => valid = false,
        }
    }
    if !empty {
        loop {
            match xml.read_event().ok()? {
                Event::End(e) if e.name().as_ref() == b"row" => break,
                Event::Empty(c) if valid && c.name().as_ref() == b"c" => {
                    if let Some((col, s)) = cell(&c, n) {
                        if style.cells.len() < 256
                            && style.cells.last().is_none_or(|&(old, _)| old < col)
                        {
                            style.cells.push((col, s));
                            continue;
                        }
                    }
                    valid = false;
                }
                Event::Text(t) if t.iter().all(u8::is_ascii_whitespace) => {}
                Event::Start(e) => {
                    valid = false;
                    xml.read_to_end(e.name()).ok()?;
                }
                Event::DocType(_) | Event::Eof => return None,
                _ => valid = false,
            }
        }
    }
    Some((valid && (style.height.is_some() || !style.cells.is_empty())).then_some(style))
}

struct Run {
    header_end: usize,
    start: usize,
    last_tag: std::ops::Range<usize>,
    first: u32,
    last: u32,
    style: Style,
}

fn find_run(prefix: &[u8]) -> Option<Run> {
    // buffer_position is used to slice the original UTF-8 stream.
    if prefix.starts_with(&[0xef, 0xbb, 0xbf]) {
        return None;
    }
    let mut xml = Reader::from_reader(prefix);
    let mut data = None;
    let mut previous = 0;
    let mut run: Option<Run> = None;
    let mut worksheet = false;
    loop {
        let start = xml.buffer_position() as usize;
        let event = xml.read_event().ok()?;
        let empty = matches!(event, Event::Empty(_));
        match event {
            Event::Start(t) if !worksheet && t.name().as_ref() == b"worksheet" => {
                if t.try_get_attribute("xmlns").ok()??.value.as_ref() != NS {
                    return None;
                }
                worksheet = true;
            }
            Event::Start(t) if worksheet && data.is_none() && t.name().as_ref() == b"sheetData" => {
                if t.attributes().next().is_some() {
                    return None;
                }
                data = Some(xml.buffer_position() as usize);
            }
            Event::Start(t) if worksheet && data.is_none() => {
                xml.read_to_end(t.name()).ok()?;
            }
            Event::Empty(_) if worksheet && data.is_none() => {}
            Event::Decl(d) if !worksheet => {
                if d.encoding()
                    .is_some_and(|e| !e.is_ok_and(|v| v.eq_ignore_ascii_case(b"utf-8")))
                {
                    return None;
                }
            }
            Event::Text(t) if t.iter().all(u8::is_ascii_whitespace) => {}
            Event::Start(t) | Event::Empty(t) if data.is_some() && t.name().as_ref() == b"row" => {
                let n = number(&t.try_get_attribute("r").ok()??.value)?;
                if n <= previous || n > MAX_ROW {
                    return None;
                }
                let style = row(&mut xml, &t, n, empty)?;
                let end = xml.buffer_position() as usize;
                if let Some(style) = style {
                    match &mut run {
                        Some(r) if n == previous + 1 && style == r.style => {
                            r.last = n;
                            r.last_tag = start..end;
                        }
                        _ => {
                            run = Some(Run {
                                header_end: data?,
                                start,
                                last_tag: start..end,
                                first: n,
                                last: n,
                                style,
                            })
                        }
                    }
                } else {
                    run = None;
                }
                previous = n;
                if end >= PREFIX / 2 && run.as_ref().is_some_and(|r| r.last > r.first) {
                    return run;
                }
            }
            Event::End(e) if data.is_some() && e.name().as_ref() == b"sheetData" => return run,
            _ => return None,
        }
    }
}

// Split only the row digits of the previously XML-validated r attributes. The
// remaining bytes (including style indexes and heights) must match literally.
fn template<'a>(raw: &'a [u8], row: u32, cells: usize) -> Option<Vec<&'a [u8]>> {
    let mut parts = Vec::with_capacity(cells + 2);
    let digits = row.to_string();
    let mut from = 0;
    for (pos, _) in raw.windows(4).enumerate().filter(|(_, v)| *v == b" r=\"") {
        let mut at = pos + 4;
        while raw.get(at)?.is_ascii_uppercase() {
            at += 1;
        }
        let end = at + digits.len();
        if raw.get(at..end)? != digits.as_bytes() || raw.get(end) != Some(&b'"') {
            return None;
        }
        parts.push(&raw[from..at]);
        from = end;
    }
    parts.push(&raw[from..]);
    (parts.len() == cells + 2).then_some(parts)
}

fn valid_footer(footer: &[u8]) -> bool {
    let Some(body) = footer.strip_prefix(b"</sheetData>") else {
        return false;
    };
    let mut xml = Reader::from_reader(body);
    // The worksheet opener is in the preserved header.
    xml.config_mut().allow_unmatched_ends = true;
    let mut closed = false;
    loop {
        match xml.read_event() {
            Ok(Event::End(e)) if !closed && e.name().as_ref() == b"worksheet" => closed = true,
            Ok(Event::Start(e)) if !closed && e.name().as_ref() != b"sheetData" => {
                if xml.read_to_end(e.name()).is_err() {
                    return false;
                }
            }
            Ok(Event::Empty(e)) if !closed && e.name().as_ref() != b"sheetData" => {}
            Ok(Event::Text(t)) if t.iter().all(u8::is_ascii_whitespace) => {}
            Ok(Event::Comment(_)) => {}
            Ok(Event::Eof) => return closed,
            _ => return false,
        }
    }
}

pub fn compact(reader: impl BufRead, declared_size: u64) -> Result<Option<Vec<u8>>, String> {
    let mut input = reader.take(declared_size.saturating_add(1));
    let mut prefix = Vec::new();
    (&mut input)
        .take(PREFIX as u64)
        .read_to_end(&mut prefix)
        .map_err(|e| e.to_string())?;
    let Some(mut run) = find_run(&prefix) else {
        return Ok(None);
    };
    let Some(parts) = template(
        &prefix[run.last_tag.clone()],
        run.last,
        run.style.cells.len(),
    ) else {
        return Ok(None);
    };
    let mut offset = run.last_tag.end as u64;
    let mut rest = BufReader::with_capacity(
        128 * 1024,
        Cursor::new(&prefix[run.last_tag.end..]).chain(input),
    );
    let mut expected = Vec::new();
    let mut got = Vec::new();
    let mut footer = Vec::new();
    loop {
        // Checking one tag before reading the row keeps the original footer
        // verbatim, and bounds memory even for a malformed expanding ZIP entry.
        got.clear();
        let n = (&mut rest)
            .take(4096)
            .read_until(b'>', &mut got)
            .map_err(|e| e.to_string())?;
        offset += n as u64;
        let begin = got
            .iter()
            .position(|b| !b.is_ascii_whitespace())
            .unwrap_or(n);
        if got.get(begin..) == Some(b"</sheetData>") {
            footer.extend_from_slice(b"</sheetData>");
            let n = rest
                .take(FOOTER + 1)
                .read_to_end(&mut footer)
                .map_err(|e| e.to_string())?;
            if n as u64 > FOOTER {
                return Ok(None);
            }
            if offset + n as u64 != declared_size {
                return Err("工作表实际大小与 ZIP 声明不符".into());
            }
            break;
        }
        if n == 0 || run.last >= MAX_ROW {
            return Ok(None);
        }
        let digits = (run.last + 1).to_string();
        expected.clear();
        expected.extend_from_slice(parts[0]);
        for &p in &parts[1..] {
            expected.extend_from_slice(digits.as_bytes());
            expected.extend_from_slice(p);
        }
        if !expected.starts_with(&got[begin..]) || begin == n {
            return Ok(None);
        }
        let read = n - begin;
        got.resize(expected.len() + begin, 0);
        if let Err(e) = rest.read_exact(&mut got[n..]) {
            if e.kind() == std::io::ErrorKind::UnexpectedEof {
                return Ok(None);
            }
            return Err(e.to_string());
        }
        if got[begin..] != expected {
            return Ok(None);
        }
        offset += (expected.len() - read) as u64;
        run.last += 1;
    }
    if !valid_footer(&footer) {
        return Ok(None);
    }
    Ok(crate::sheet_defaults::rewrite(
        &prefix[..run.header_end],
        &prefix[run.header_end..run.start],
        &footer,
        run.first,
        run.last,
        run.style.height.as_deref(),
        &run.style.cells,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_cells_break_the_candidate_and_refs_must_match_each_row() {
        let xml = br#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="2"/></row><row r="2"><c r="A2" s="2"><v>0</v></c></row><row r="3"><c r="A2" s="2"/></row><row r="4"><c r="A4" s="2"/></row><row r="5"><c r="A5" s="2"/></row></sheetData></worksheet>"#;
        let r = find_run(xml).unwrap();
        assert_eq!((r.first, r.last), (4, 5));
        assert_eq!(r.style.cells, [(1, 2)]);
        let parts = template(&xml[r.last_tag], 5, 1).unwrap();
        assert_eq!(parts.concat(), br#"<row r=""><c r="A" s="2"/></row>"#);
    }
}
