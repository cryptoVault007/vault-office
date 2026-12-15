'use strict';

// Match the pinned editor's input decoding. Native code restores the original encoding on save.
function decodeOriginal(bytes) {
  for (const encoding of ['utf-8', 'gb18030']) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch {}
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

// The native side keeps the last successfully saved bytes. Undo the old branch
// before applying a new one, including Undo/Redo after a successful Ctrl+S.
function structureDelta(saved, current) {
  let common = 0;
  while (common < saved.length && common < current.length) {
    const a = saved[common], b = current[common];
    if (a.row !== b.row || a.start !== b.start || a.count !== b.count) break;
    common++;
  }
  return saved.slice(common).reverse().map(op => ({ ...op, count: -op.count })).concat(current.slice(common));
}

function exportCsv(workbook, original, { saved = [], operations = [], literals = [] }) {
  if (workbook.SheetNames.length !== 1) throw Error('CSV 只能保存一张工作表，请保留一张工作表后再保存。');
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const rows = [];
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const cell = sheet[key];
    if (cell.v == null && !cell.f) continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    const text = cell.f ? '=' + cell.f : cell.t === 's' ? cell.v : XLSX.utils.format_cell(cell);
    if (text === '') continue;
    (rows[r] ||= [])[c] = String(text);
  }
  // The SDK leaves upper-case _Xhhhh_ unescaped in its exported shared strings.
  // Use only those exact text cells from the same snapshot, never reverse-map values.
  for (const [r, c, value] of literals) (rows[r] ||= [])[c] = value;
  const edits = structureDelta(saved, operations);

  const header = /^sep=([^\r\n])(\r\n|\r|\n)/.exec(original);
  const separator = header?.[1] || ',';
  const parts = header ? [header[0]] : [];
  let row = 0, sourceRow = 0, pos = header?.[0].length || 0;
  let lineEnding = header?.[2], lastEnding = '', previousEnding;
  function appendRow(fields, ending) {
    const cells = rows[row++] || [];
    const output = [];
    for (let col = 0; col < Math.max(cells.length, fields.length); col++) {
      const raw = fields[col] || '';
      const quoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2;
      const previous = quoted ? raw.slice(1, -1).replaceAll('""', '"') : raw;
      if (row > 1048576 || col >= 16384 || previous.length > 32767) {
        throw Error('原 CSV 超出工作表行列或单元格文本上限，无法完整保存。');
      }
      const value = cells[col] ?? '';
      // The SDK normalizes in-cell CRLF. Keep unchanged source fields byte-for-byte after encoding.
      if (value === previous || previous.replace(/\r\n/g, '\n') === value) output.push(raw);
      else output.push(quoted || value.includes(separator) || /["\r\n]/.test(value)
        ? '"' + value.replaceAll('"', '""') + '"' : value);
    }
    if (previousEnding !== undefined) parts.push(previousEnding || lineEnding || '\r\n');
    parts.push(output.join(separator));
    previousEnding = ending;
  }

  // Retain ragged rows, trailing empty fields and the actual quoting/newline of every untouched record.
  while (pos < original.length) {
    const fields = [];
    let ending = '';
    for (;;) {
      const start = pos;
      let quoted = false;
      while (pos < original.length) {
        const ch = original[pos];
        if (ch === '"' && (quoted || pos === start)) {
          if (quoted && original[pos + 1] === '"') pos++;
          else quoted = !quoted;
        } else if (!quoted && (ch === separator || ch === '\r' || ch === '\n')) break;
        pos++;
      }
      fields.push(original.slice(start, pos));
      if (original[pos] === separator) { pos++; continue; }
      if (pos < original.length) {
        ending = original[pos] === '\r' && original[pos + 1] === '\n' ? '\r\n' : original[pos];
        pos += ending.length;
        lineEnding ||= ending;
      }
      break;
    }
    // Missing cells in the XLSX snapshot also represent a clear. Only an
    // explicit structural edit may shrink the original width or remove a row.
    let target = sourceRow++;
    for (const { row: wholeRow, start, count } of edits) {
      if (wholeRow) {
        if (target < start) continue;
        if (count < 0 && target < start - count) { target = -1; break; }
        target += count;
      } else if (start < fields.length) {
        if (count < 0) fields.splice(start, -count);
        else fields.splice(start, 0, ...Array(count).fill(''));
      }
    }
    lastEnding = ending;
    if (target < 0) continue;
    if (target >= 1048576) throw Error('插入行后超出工作表上限，无法完整保存。');
    while (row < target) appendRow([], lineEnding);
    appendRow(fields, ending);
  }
  while (row < rows.length) appendRow([], lastEnding);
  if (previousEnding !== undefined) {
    // Without a final newline, a lone empty field would vanish on reopen.
    if (!lastEnding && parts[parts.length - 1] === '') parts[parts.length - 1] = '""';
    parts.push(lastEnding);
  }
  return new TextEncoder().encode(parts.join('')).buffer;
}

// The spreadsheet viewer requests one in-memory conversion per worker.
self.onmessage = async ({ data }) => {
  try {
    importScripts('./xlsx.full.min.js');
    let bytes;
    if (data?.operation === 'csv-to-xlsx' && typeof data.data === 'string') {
      // Explicit delimiter mode keeps identifiers, formula-like text and markup as literal fields.
      const text = /^sep=[^\r\n](?:\r\n|\r|\n)/.test(data.data) ? data.data : 'sep=,\n' + data.data;
      const workbook = XLSX.read(text, { type: 'string', raw: true });
      // SheetJS decodes OOXML escapes twice for inline strings. Protect literal
      // underscores in shared strings, leaving real line breaks and formulas alone.
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      let bookSST = false;
      if (/_x[0-9a-f]{4}_/i.test(text)) {
        for (const key in sheet) {
          const cell = sheet[key];
          if (cell.t !== 's' || cell.f || !/_x[0-9a-f]{4}_/i.test(cell.v)) continue;
          cell.v = cell.v.replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_');
          bookSST = true;
        }
      }
      bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx', bookSST });
    } else if (data?.operation === 'export-csv') {
      const [xlsx, original] = await Promise.all([data.workbook.arrayBuffer(), data.original.arrayBuffer()]);
      const bytesView = new Uint8Array(xlsx);
      if (bytesView[0] !== 80 || bytesView[1] !== 75 || bytesView[2] !== 3 || bytesView[3] !== 4) {
        throw Error('未收到有效的工作簿快照，无法保存 CSV。');
      }
      const workbook = XLSX.read(bytesView, { type: 'array' });
      bytes = exportCsv(workbook, decodeOriginal(original), data);
    } else throw Error('CSV 转换请求无效');
    self.postMessage({ ok: true, data: bytes }, [bytes]);
  } catch (error) {
    self.postMessage({ ok: false, error: error.message });
  }
};
