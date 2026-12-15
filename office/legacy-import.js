'use strict';

// A fresh worker owns each conversion. Host-side validation still checks the
// OOXML package before the user can save the converted copy.
function convertBinaryWorkbook(bytes) {
  // The pinned x2t has no XLSB import mapping. Forcing that path silently
  // drops cells, so use the same SheetJS distribution as the CSV worker.
  const options = { type: 'array', xlfn: true, cellStyles: true };
  const source = XLSX.read(bytes, { ...options, bookFiles: true, bookVBA: true });
  if (!source.keys?.includes('xl/workbook.bin') || !source.SheetNames.length) throw Error();
  if (source.vbaraw || source.keys.some(name => /\/(?:vbaProject\.bin$|activeX\/|(?:intl)?macrosheets\/)/i.test(name))) {
    throw Error('macro');
  }
  const buffer = XLSX.write(source, { ...options, bookType: 'xlsx' });
  // SheetJS emits its XLSB default content type even for ordinary XLSX.
  // Drop that unused declaration only after confirming there is no binary part.
  const zip = XLSX.CFB.read(new Uint8Array(buffer), { type: 'array' });
  if (zip.FullPaths.some(name => /\.bin$/i.test(name))) throw Error('macro');
  const types = XLSX.CFB.find(zip, '/[Content_Types].xml');
  const unused = '<Default Extension="bin" ContentType="application/vnd.ms-excel.sheet.binary.macroEnabled.main"/>';
  types.content = new TextEncoder().encode(new TextDecoder().decode(types.content).replace(unused, ''));
  types.size = types.content.length;
  const output = XLSX.CFB.write(zip, { fileType: 'zip', type: 'array', compression: true });
  const copy = XLSX.read(output, options);
  if (JSON.stringify(source.SheetNames) !== JSON.stringify(copy.SheetNames)) throw Error();
  for (const name of source.SheetNames) {
    const sheet = source.Sheets[name];
    for (const address of Object.keys(sheet)) {
      if (address.startsWith('!')) continue;
      const cell = sheet[address], saved = copy.Sheets[name][address];
      if (cell.t !== 'z' && (!saved || cell.v !== saved.v || cell.f !== saved.f)) throw Error();
    }
  }
  return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength);
}

self.onmessage = async ({ data }) => {
  self.onmessage = null;
  try {
    const { ext, buffer } = data;
    if (!['doc', 'xls', 'ppt', 'xlsb'].includes(ext) || !(buffer instanceof ArrayBuffer) || !buffer.byteLength) throw Error();
    const bytes = new Uint8Array(buffer);
    importScripts('/libs/sheetjs/xlsx.full.min.js');
    let output;
    if (ext === 'xlsb') {
      output = convertBinaryWorkbook(bytes);
    } else {
      const paths = XLSX.CFB.read(bytes, { type: 'array' }).FullPaths;
      const stream = { doc: /^WordDocument$/i, xls: /^(?:Book|Workbook)$/i, ppt: /^PowerPoint Document$/i };
      if (!paths.some(path => stream[ext].test(path.split('/')[1]))) throw Error();
      if (paths.some(path => /\/(?:VBA|_VBA_PROJECT(?:_CUR)?|Macros|ActiveX)(?:\/|$)/i.test(path))) throw Error('macro');
      const dir = '/sdkjs/common/wasm/x2t/';
      importScripts(dir + 'x2t_helper.js');
      const converter = AscCommon.x2t;
      converter.SCRIPT_PATH = dir + 'x2t.js';
      converter.WASM_PATH = dir + 'x2t.wasm.br';
      converter.setFontSources([]);
      const { binary, fileExt } = await converter.convertDocument(bytes, 'import', ext);
      if (fileExt !== '.' + ext + 'x' || !binary?.length) throw Error();
      output = binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength);
    }
    self.postMessage({ buffer: output }, [output]);
  } catch (error) {
    self.postMessage({ error: error.message === 'macro' ? '不支持转换含宏或 ActiveX 控件的文件。'
      : '无法完整转换此文档。请检查文件格式、加密状态和文件内容。' });
  }
};
